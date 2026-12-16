// Lookout Worker: companion page (static assets), web brain tester, redacted turn mirror,
// health check, and a scheduled fire-alert sweep.

import { env } from "cloudflare:workers";
import { alertLine, handleMessage, type BrainContext } from "./lib/brain.ts";
import { allow, ensureSchema, pruneRateLimits, recentTurns } from "./lib/db.ts";
import { fireAlertsAt } from "./lib/fireWeather.ts";
import { DEFAULT_BASE_URL } from "./lib/nebius.ts";
import { hashPerson, redact } from "./lib/privacy.ts";

function context(): BrainContext {
	return {
		db: env.DB,
		nebius: {
			apiKey: env.NEBIUS_API_KEY,
			model: env.NEBIUS_MODEL_ID,
			baseUrl: env.NEBIUS_BASE_URL || DEFAULT_BASE_URL,
		},
	};
}

function json(data: unknown, status = 200): Response {
	return Response.json(data, {
		status,
		headers: { "Cache-Control": "no-store" },
	});
}

const WEB_LIMITS = { windowSec: 600, perIp: 40, perSession: 25, perDay: 2000 };

async function brain(request: Request): Promise<Response> {
	let body: { session?: unknown; text?: unknown };
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Send JSON: { "session": "...", "text": "START" }' }, 400);
	}
	const session = typeof body.session === "string" ? body.session.slice(0, 64) : "";
	const text = typeof body.text === "string" ? body.text : "";
	if (!session || !text.trim()) return json({ error: "session and text are required" }, 400);

	// The web tester spends real model tokens, so cap it per visitor, per session and overall.
	await ensureSchema(env.DB);
	const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
	const ipKey = await hashPerson(env.HASH_SECRET, `ip:${ip}`);
	const userId = await hashPerson(env.HASH_SECRET, `web:${session}`);
	const allowed =
		(await allow(env.DB, `ip:${ipKey}`, WEB_LIMITS.perIp, WEB_LIMITS.windowSec)) &&
		(await allow(env.DB, `s:${userId}`, WEB_LIMITS.perSession, WEB_LIMITS.windowSec)) &&
		(await allow(env.DB, "web:all", WEB_LIMITS.perDay, 86_400));
	if (!allowed) {
		return json(
			{
				error:
					"Scout needs a breather. Too many messages from here right now; try again in a few minutes.",
			},
			429,
		);
	}
	const started = Date.now();
	const result = await handleMessage(context(), userId, text);
	return json({ ...result, totalMs: Date.now() - started });
}

async function turns(): Promise<Response> {
	await ensureSchema(env.DB);
	const rows = await recentTurns(env.DB, 5);
	return json({
		turns: rows.map((r) => ({
			who: `${r.user_id.slice(0, 8)}…`,
			direction: r.direction,
			text: redact(r.text),
			model: r.model,
			latencyMs: r.latency_ms,
			at: new Date(r.created_at).toISOString(),
		})),
	});
}

async function health(): Promise<Response> {
	let db = false;
	try {
		await env.DB.prepare("SELECT 1").first();
		db = true;
	} catch (err) {
		console.error("health db check failed", err);
	}
	return json({
		ok: true,
		db,
		nebiusConfigured: Boolean(env.NEBIUS_API_KEY && env.NEBIUS_MODEL_ID),
	});
}

/** Every few minutes: check fire alerts for each watched ZIP and queue a text per new alert. */
async function sweepAlerts(): Promise<void> {
	await ensureSchema(env.DB);
	await pruneRateLimits(env.DB);
	const { results: zips } = await env.DB.prepare(
		"SELECT zip, MIN(lat) AS lat, MIN(lon) AS lon FROM users WHERE state = 'active' AND zip IS NOT NULL GROUP BY zip",
	).all<{ zip: string; lat: number; lon: number }>();

	for (const z of zips) {
		let alerts;
		try {
			alerts = await fireAlertsAt(z.lat, z.lon);
		} catch (err) {
			console.error("sweep lookup failed", z.zip, err);
			continue;
		}
		if (alerts.length === 0) continue;

		const { results: users } = await env.DB.prepare(
			"SELECT id, place FROM users WHERE state = 'active' AND zip = ?",
		)
			.bind(z.zip)
			.all<{ id: string; place: string }>();

		for (const alert of alerts) {
			for (const u of users) {
				const inserted = await env.DB.prepare(
					"INSERT OR IGNORE INTO alerts_sent (user_id, alert_id, created_at) VALUES (?, ?, ?)",
				)
					.bind(u.id, alert.id, Date.now())
					.run();
				if (!inserted.meta.changes) continue;
				const text = `Lookout alert for ${u.place}: ${alertLine([alert])} Today: don't mow or use anything that sparks, move patio cushions and doormats inside, and keep your phone charged. Text STATUS for updates.`;
				// Delivery via Linq comes next; until then alerts are queued in the outbox.
				await env.DB.prepare("INSERT INTO outbox (user_id, text, created_at) VALUES (?, ?, ?)")
					.bind(u.id, text, Date.now())
					.run();
			}
		}
	}
}

export default {
	async fetch(request): Promise<Response> {
		const url = new URL(request.url);
		try {
			if (url.pathname === "/api/health") return await health();
			if (url.pathname === "/api/turns" && request.method === "GET") return await turns();
			if (url.pathname === "/api/brain" && request.method === "POST") return await brain(request);
			if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
		} catch (err) {
			console.error("request failed", url.pathname, err);
			return json({ error: "Something went wrong. Try again in a moment." }, 500);
		}
		return new Response("Not found", { status: 404 });
	},

	async scheduled(_controller, _env, ctx): Promise<void> {
		ctx.waitUntil(sweepAlerts());
	},
} satisfies ExportedHandler;
