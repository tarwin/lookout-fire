// Lookout Worker: companion page (static assets), web brain tester, redacted turn mirror,
// health check, and a scheduled fire-alert sweep.

import { env } from "cloudflare:workers";
import { observeGeneration } from "./lib/aiobs.ts";
import { handleMessage, isStop, type BrainContext } from "./lib/brain.ts";
import {
	allow,
	firstDelivery,
	pruneLinqEvents,
	pruneModelCalls,
	pruneRateLimits,
	recentTurns,
	rememberChat,
} from "./lib/db.ts";
import { inboundMessage, LinqClient, verifyWebhook, type InboundMessage } from "./lib/linq.ts";
import { log } from "./lib/logs.ts";
import { DEFAULT_BASE_URL } from "./lib/nebius.ts";
import { hashPerson, ipBucket, redact } from "./lib/privacy.ts";
import { flushOutbox, runSweep } from "./lib/sweep.ts";
import { signSession, verifySession, verifyTurnstile } from "./lib/turnstile.ts";

/** Secrets deployed as the placeholder "unset" count as missing, so Lookout uses its fallback. */
function secret(value: string | undefined): string {
	return value && value !== "unset" ? value : "";
}

function context(): BrainContext {
	return {
		db: env.DB,
		hashSecret: env.HASH_SECRET,
		nebius: {
			apiKey: secret(env.NEBIUS_API_KEY),
			model: secret(env.NEBIUS_MODEL_ID),
			baseUrl: env.NEBIUS_BASE_URL || DEFAULT_BASE_URL,
			observe: observeGeneration,
		},
		publicNumber: secret(env.LINQ_NUMBER) || undefined,
	};
}

function json(data: unknown, status = 200): Response {
	return Response.json(data, {
		status,
		headers: { "Cache-Control": "no-store" },
	});
}

const WEB_LIMITS = {
	windowSec: 600,
	perIpWindow: 40,
	perSessionWindow: 25,
	perIpDay: 150,
	newSessionsPerIpWindow: 10,
	// Shared daily model budget for the web tester. Past it, Lookout still answers,
	// using the keyword fallback instead of the model, so one visitor can't shut it off for everyone.
	modelPerDay: 2000,
};

/** Exchanges a Turnstile token for a signed chat session. */
async function newSession(request: Request): Promise<Response> {
	let body: { turnstile?: unknown };
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Send JSON: { "turnstile": "<token>" }' }, 400);
	}
	const rawIp = request.headers.get("CF-Connecting-IP");
	const ipKey = await hashPerson(env.HASH_SECRET, `ip:${ipBucket(rawIp ?? "unknown")}`);
	if (
		!(await allow(env.DB, `sess:${ipKey}`, WEB_LIMITS.newSessionsPerIpWindow, WEB_LIMITS.windowSec))
	) {
		return json({ error: "Too many new chats from here. Try again in a few minutes." }, 429);
	}
	const ok = await verifyTurnstile({
		secret: env.TURNSTILE_SECRET,
		token: body.turnstile,
		ip: rawIp,
		hostnames: env.TURNSTILE_HOSTNAMES,
	});
	if (!ok)
		return json({ error: "Couldn't verify this browser. Refresh the page and try again." }, 403);
	return json(await signSession(env.HASH_SECRET));
}

async function brain(request: Request): Promise<Response> {
	let body: { session?: unknown; text?: unknown };
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Send JSON: { "session": "...", "text": "START" }' }, 400);
	}
	const text = typeof body.text === "string" ? body.text.slice(0, 500) : "";
	if (!text.trim()) return json({ error: "text is required" }, 400);
	const session = await verifySession(env.HASH_SECRET, body.session);
	if (!session) return json({ error: "Chat session missing or expired.", needsSession: true }, 401);

	// The web tester spends real model tokens, so cap it per visitor and per session.
	const ip = ipBucket(request.headers.get("CF-Connecting-IP") ?? "unknown");
	const ipKey = await hashPerson(env.HASH_SECRET, `ip:${ip}`);
	// Web tester IDs start with "w_". Only these ever appear in the public mirror.
	const userId = `w_${(await hashPerson(env.HASH_SECRET, `web:${session}`)).slice(2)}`;
	const allowed =
		(await allow(env.DB, `ip:${ipKey}`, WEB_LIMITS.perIpWindow, WEB_LIMITS.windowSec)) &&
		(await allow(env.DB, `ipday:${ipKey}`, WEB_LIMITS.perIpDay, 86_400)) &&
		(await allow(env.DB, `s:${userId}`, WEB_LIMITS.perSessionWindow, WEB_LIMITS.windowSec));
	if (!allowed) {
		return json(
			{
				error:
					"Scout needs a breather. Too many messages from here right now; try again in a few minutes.",
			},
			429,
		);
	}
	const ctx = context();
	if (!(await allow(env.DB, "web:model", WEB_LIMITS.modelPerDay, 86_400))) {
		ctx.nebius = { ...ctx.nebius, apiKey: "" }; // budget spent: keyword fallback, no model calls
	}
	const started = Date.now();
	const result = await handleMessage(ctx, userId, text);
	const totalMs = Date.now() - started;
	log.info("web chat message handled", {
		total_ms: totalMs,
		reply_count: result.replies.length,
		model_budget_spent: !ctx.nebius.apiKey,
	});
	return json({ ...result, totalMs });
}

const TEXT_LIMITS = {
	perUserWindow: 30,
	windowSec: 600,
	perUserDay: 200,
	modelPerDay: 5000,
};

function linq(): LinqClient {
	return new LinqClient(secret(env.LINQ_API_KEY));
}

/** Linq webhook: verify, dedupe, answer 200 fast, then reply in the background. */
async function linqWebhook(
	request: Request,
	waitUntil: (p: Promise<unknown>) => void,
): Promise<Response> {
	const raw = await request.text();
	if (raw.length > 256_000) return json({ error: "too large" }, 413);
	if (!(await verifyWebhook(secret(env.LINQ_WEBHOOK_SECRET), request.headers, raw))) {
		return json({ error: "bad signature" }, 401);
	}
	let event: Parameters<typeof inboundMessage>[0];
	try {
		event = JSON.parse(raw);
	} catch {
		return json({ error: "bad json" }, 400);
	}
	const msg = inboundMessage(event);
	if (!msg) return json({ ok: true, ignored: true });
	if (!(await firstDelivery(env.DB, msg.eventId))) return json({ ok: true, duplicate: true });
	log.info("linq inbound text accepted", { has_text: Boolean(msg.text) });
	waitUntil(
		replyToText(msg).catch((err: unknown) => {
			console.error("linq reply failed", err);
			log.error("linq reply failed", {
				error: err instanceof Error ? err.name : "unknown",
			});
		}),
	);
	return json({ ok: true });
}

async function replyToText(msg: InboundMessage): Promise<void> {
	const client = linq();
	const userId = await hashPerson(env.HASH_SECRET, `phone:${msg.from}`);
	await rememberChat(env.DB, userId, msg.chatId);

	const send = async (texts: string[], media: (string | null)[] = []) => {
		for (const [i, text] of texts.entries()) {
			if (!client.configured) {
				console.warn("Linq not configured; reply not sent");
				return;
			}
			const image = media[i];
			await client.send(
				msg.chatId,
				text,
				`${msg.eventId}:${i}`,
				image ? `${env.PUBLIC_ORIGIN}${image}` : null,
			);
		}
	};

	if (!msg.text) {
		await send(["I can only read text for now. Text HELP to see what I can do."]);
		return;
	}
	// STOP always gets through. Everything else is capped per person.
	if (!isStop(msg.text)) {
		const allowed =
			(await allow(env.DB, `t:${userId}`, TEXT_LIMITS.perUserWindow, TEXT_LIMITS.windowSec)) &&
			(await allow(env.DB, `tday:${userId}`, TEXT_LIMITS.perUserDay, 86_400));
		if (!allowed) {
			console.warn("text rate limit hit", userId.slice(0, 8));
			return;
		}
	}
	const ctx = context();
	if (!(await allow(env.DB, "text:model", TEXT_LIMITS.modelPerDay, 86_400))) {
		ctx.nebius = { ...ctx.nebius, apiKey: "" };
	}
	if (client.configured) await client.typing(msg.chatId, true);
	try {
		const result = await handleMessage(ctx, userId, msg.text);
		if (result.react && msg.messageId && client.configured) await client.react(msg.messageId);
		await send(result.replies, result.media);
		// Scout's name and photo in their Messages, once there's been a reply in the chat.
		if (result.newSubscriber && client.configured) await client.shareContactCard(msg.chatId);
	} finally {
		if (client.configured) await client.typing(msg.chatId, false);
	}
}

/** Public page config. The Linq number is meant to be shown, so it is safe to return. */
function config(): Response {
	return json({ linqNumber: secret(env.LINQ_NUMBER) || null });
}

async function turns(): Promise<Response> {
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
		nebiusConfigured: Boolean(secret(env.NEBIUS_API_KEY) && secret(env.NEBIUS_MODEL_ID)),
		linqConfigured: Boolean(secret(env.LINQ_API_KEY) && secret(env.LINQ_WEBHOOK_SECRET)),
	});
}

/** Every 10 minutes: housekeeping, then warnings, all-clears, heads-ups and weekly tasks. */
async function scheduledWork(): Promise<void> {
	const started = Date.now();
	try {
		await pruneRateLimits(env.DB);
		await pruneLinqEvents(env.DB);
		await pruneModelCalls(env.DB);
		await runSweep(env.DB);
		await flushOutbox(env.DB, linq(), env.PUBLIC_ORIGIN);
	} catch (err) {
		log.error("scheduled sweep failed", {
			duration_ms: Date.now() - started,
			error: err instanceof Error ? err.name : "unknown",
		});
		throw err;
	}
	log.info("scheduled sweep finished", { duration_ms: Date.now() - started });
}

export default {
	async fetch(request, _env, ctx): Promise<Response> {
		const url = new URL(request.url);
		try {
			if (url.pathname === "/api/health") return await health();
			if (url.pathname === "/api/turns" && request.method === "GET") return await turns();
			if (url.pathname === "/api/config" && request.method === "GET") return config();
			if (url.pathname === "/api/linq/webhook" && request.method === "POST")
				return await linqWebhook(request, (p) => ctx.waitUntil(p));
			if (url.pathname === "/api/session" && request.method === "POST")
				return await newSession(request);
			if (url.pathname === "/api/brain" && request.method === "POST") return await brain(request);
			if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
		} catch (err) {
			console.error("request failed", url.pathname, err);
			return json({ error: "Something went wrong. Try again in a moment." }, 500);
		}
		return new Response("Not found", { status: 404 });
	},

	async scheduled(_controller, _env, ctx): Promise<void> {
		ctx.waitUntil(scheduledWork());
	},
} satisfies ExportedHandler;
