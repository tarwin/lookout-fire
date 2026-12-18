import "./offline.ts";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { keywordProfile } from "../src/lib/profile.ts";
import { fireLevel } from "../src/lib/fireWeather.ts";
import { chat, decide, looksLikeReasoning } from "../src/lib/nebius.ts";
import { stripGreeting } from "../src/lib/brain.ts";
import { analyticsId, ipBucket, redact } from "../src/lib/privacy.ts";
import { rankTasks } from "../src/lib/tasks.ts";
import { signSession, verifySession } from "../src/lib/turnstile.ts";
import { webhookSignature } from "../src/lib/linq.ts";
import { hashPerson } from "../src/lib/privacy.ts";
import { runSweep } from "../src/lib/sweep.ts";

function linqEvent(from: string, text: string, extra: Record<string, unknown> = {}) {
	return {
		api_version: "v3",
		webhook_version: "2026-02-03",
		event_type: "message.received",
		event_id: crypto.randomUUID(),
		created_at: new Date().toISOString(),
		data: {
			chat: { id: `chat-${from}`, is_group: false },
			id: crypto.randomUUID(),
			direction: "inbound",
			sender_handle: { handle: from, is_me: false, service: "iMessage" },
			parts: [{ type: "text", value: text }],
			service: "iMessage",
			...extra,
		},
	};
}

async function deliver(event: unknown, opts: { secret?: string; ageSec?: number } = {}) {
	const body = JSON.stringify(event);
	const id = `msg_${crypto.randomUUID()}`;
	const ts = Math.floor(Date.now() / 1000) - (opts.ageSec ?? 0);
	const sig = await webhookSignature(opts.secret ?? env.LINQ_WEBHOOK_SECRET, id, ts, body);
	return exports.default.fetch("https://lookout.test/api/linq/webhook?version=2026-02-03", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"webhook-id": id,
			"webhook-timestamp": String(ts),
			"webhook-signature": sig,
		},
		body,
	});
}

/** Replies run after the 200 (waitUntil), so poll for them. */
async function outgoingFor(from: string, count: number): Promise<string[]> {
	const userId = await hashPerson(env.HASH_SECRET, `phone:${from}`);
	for (let i = 0; i < 50; i++) {
		const { results } = await env.DB.prepare(
			"SELECT text FROM turns WHERE user_id = ? AND direction = 'out' ORDER BY id",
		)
			.bind(userId)
			.all<{ text: string }>();
		if (results.length >= count) return results.map((r) => r.text);
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`expected ${count} replies for ${from}`);
}

async function newSession(): Promise<string> {
	return (await signSession(env.HASH_SECRET)).session;
}

interface BrainReply {
	media: (string | null)[];
	replies: string[];
	telemetry: { model: string; latencyMs: number }[];
}

async function say(session: string, text: string): Promise<BrainReply> {
	const res = await exports.default.fetch("https://lookout.test/api/brain", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ session, text }),
	});
	expect(res.status).toBe(200);
	return res.json();
}

describe("api", () => {
	it("reports health", async () => {
		const res = await exports.default.fetch("https://lookout.test/api/health");
		expect(res.status).toBe(200);
		const body: { ok: boolean; db: boolean } = await res.json();
		expect(body).toMatchObject({ ok: true, db: true });
	});

	it("runs START -> ZIP -> questions -> task -> DONE", async () => {
		const s = await newSession();
		expect((await say(s, "START")).replies[0]).toMatch(/ZIP/);

		const zip = await say(s, "95814");
		expect(zip.replies.join(" ")).toMatch(/Sacramento, CA/);

		await say(s, "wood shake");
		await say(s, "deck yes, fence yes");
		await say(s, "a lot of trees");
		const last = await say(s, "not sure");
		const text = last.replies.join("\n");
		expect(text).toMatch(/Your top prep task/);
		expect(text).toMatch(/DONE/);

		expect(last.media.some((m) => m?.startsWith("/img/task-"))).toBe(true);

		const status = await say(s, "STATUS");
		expect(status.replies[0]).toMatch(/Sacramento, CA: Next 24 hours: up to 95°F/);

		const share = await say(s, "SHARE");
		expect(share.replies[1]).toMatch(/Lookout.*helpscoutlookout\.com/);

		const done = await say(s, "DONE");
		expect(done.replies.join("\n")).toMatch(/checked off/);

		const stop = await say(s, "STOP");
		expect(stop.replies[0]).toMatch(/unsubscribed/);
	});

	it("logs model calls and fallbacks against the message that caused them", async () => {
		const s = await newSession();
		await say(s, "START");
		await say(s, "95814");
		await say(s, "cedar shake on top");
		const row = await env.DB.prepare(
			"SELECT c.kind, c.label, c.detail FROM model_calls c JOIN turns t ON t.id = c.turn_id WHERE t.text = 'cedar shake on top'",
		).all<{ kind: string; label: string; detail: string }>();
		// The model is unreachable in tests: the failed requests and the keyword fallback are logged.
		expect(row.results.some((r) => r.kind === "request" && r.label === "decide:roof#1")).toBe(true);
		expect(
			row.results.some((r) => r.label === "keywords" && r.detail?.includes("wood_shake")),
		).toBe(true);
	});

	it("sends Scout's picture with the welcome", async () => {
		const s = await newSession();
		const hello = await say(s, "START");
		expect(hello.replies[0]).toMatch(/I'm Scout from Lookout/);
		expect(hello.media[0]).toBe("/img/scout-hero.jpg");
	});

	it("asks only for the missing half of the deck and fence question", async () => {
		const s = await newSession();
		await say(s, "START");
		await say(s, "95814");
		await say(s, "metal");
		const half = await say(s, "we have a wood deck");
		expect(half.replies[0]).toBe(
			"Got it. And does a wood fence touch or connect to the house? Yes or no.",
		);
		const rest = await say(s, "no");
		expect(rest.replies[0]).toMatch(/Trees or big bushes/);
		const status = await say(s, "a few");
		expect(status.replies[0]).toMatch(/vents/);
	});

	it("mirrors turns with no raw contact details", async () => {
		const s = await newSession();
		await say(s, "START");
		await say(s, "call me at 415-555-0123 or me@example.com");
		const res = await exports.default.fetch("https://lookout.test/api/turns");
		const { turns }: { turns: { text: string; who: string }[] } = await res.json();
		const all = turns.map((t) => t.text).join("\n");
		expect(all).not.toMatch(/555-0123|example\.com/);
		expect(turns.every((t) => t.who.startsWith("w_"))).toBe(true);
	});
});

describe("linq webhook", () => {
	it("answers a signed text and runs onboarding over iMessage", async () => {
		const from = "+15550001111";
		const res = await deliver(linqEvent(from, "START"));
		expect(res.status).toBe(200);
		expect((await outgoingFor(from, 1))[0]).toContain("Scout");
		await deliver(linqEvent(from, "95814"));
		const replies = await outgoingFor(from, 3);
		expect(replies.join(" ")).toContain("Sacramento");
		const chat = await env.DB.prepare("SELECT chat_id FROM linq_chats WHERE user_id = ?")
			.bind(await hashPerson(env.HASH_SECRET, `phone:${from}`))
			.first<{ chat_id: string }>();
		expect(chat?.chat_id).toBe(`chat-${from}`);
		const raw = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM users WHERE id LIKE '%5550001111%'",
		).first<{ n: number }>();
		expect(raw?.n).toBe(0);
	});

	it("erases everything after DELETE then YES, and only then", async () => {
		const from = "+15550006666";
		const id = await hashPerson(env.HASH_SECRET, `phone:${from}`);
		const count = async (sql: string) =>
			(await env.DB.prepare(sql).bind(id).first<{ n: number }>())?.n ?? 0;
		await deliver(linqEvent(from, "START"));
		await outgoingFor(from, 1);
		await deliver(linqEvent(from, "95814"));
		await outgoingFor(from, 4);
		// YES without a DELETE first does not erase anything.
		await deliver(linqEvent(from, "yes"));
		await outgoingFor(from, 5);
		expect(await count("SELECT COUNT(*) AS n FROM users WHERE id = ?")).toBe(1);

		await deliver(linqEvent(from, "DELETE"));
		expect((await outgoingFor(from, 6)).at(-1)).toContain("Reply YES");
		await deliver(linqEvent(from, "Yes!"));
		for (let i = 0; i < 50 && (await count("SELECT COUNT(*) AS n FROM users WHERE id = ?")); i++) {
			await new Promise((r) => setTimeout(r, 50));
		}
		for (const t of [
			"users WHERE id",
			"turns WHERE user_id",
			"task_progress WHERE user_id",
			"linq_chats WHERE user_id",
		]) {
			expect(await count(`SELECT COUNT(*) AS n FROM ${t} = ?`)).toBe(0);
		}
	});

	it("shows today's fire weather, warning history and an example right after the ZIP", async () => {
		const from = "+15550007777";
		await deliver(linqEvent(from, "START"));
		await outgoingFor(from, 1);
		await deliver(linqEvent(from, "95814"));
		const [, snapshot, history, questions] = await outgoingFor(from, 4);
		expect(snapshot).toContain("Sacramento, CA is set");
		expect(snapshot).toContain("up to 95°F, humidity down to 12%, gusts to 28 mph");
		expect(snapshot).toContain("close to Red Flag conditions");
		expect(history).toContain("3 Red Flag Warning days, mostly in September and October");
		expect(history).toContain("example");
		expect(questions).toContain("first 5 feet");
		expect(questions).toContain("roof");
	});

	it("keeps iMessage conversations out of the public mirror", async () => {
		await deliver(linqEvent("+15550005555", "START"));
		await outgoingFor("+15550005555", 1);
		const { turns } = await (
			await exports.default.fetch("https://lookout.test/api/turns")
		).json<{
			turns: { who: string }[];
		}>();
		expect(turns.length).toBeGreaterThan(0);
		expect(turns.every((t) => t.who.startsWith("w_"))).toBe(true);
	});

	it("only lets a real STOP past the rate limit", async () => {
		const { isStop } = await import("../src/lib/brain.ts");
		expect(isStop(" stop! ")).toBe(true);
		expect(isStop(`ST${" ".repeat(600)}OP`)).toBe(false);
	});

	it("rejects forged, unsigned and stale deliveries", async () => {
		const forged = await deliver(linqEvent("+15550002222", "START"), {
			secret: "whsec_" + btoa("not-the-real-secret-at-all-123456"),
		});
		expect(forged.status).toBe(401);
		const stale = await deliver(linqEvent("+15550002222", "START"), { ageSec: 600 });
		expect(stale.status).toBe(401);
		const unsigned = await exports.default.fetch("https://lookout.test/api/linq/webhook", {
			method: "POST",
			body: JSON.stringify(linqEvent("+15550002222", "START")),
		});
		expect(unsigned.status).toBe(401);
	});

	it("answers a redelivered event only once and ignores group chats", async () => {
		const event = linqEvent("+15550003333", "START");
		expect(await (await deliver(event)).json()).toEqual({ ok: true });
		expect(await (await deliver(event)).json()).toEqual({ ok: true, duplicate: true });
		const group = linqEvent("+15550004444", "START", { chat: { id: "g1", is_group: true } });
		expect(await (await deliver(group)).json()).toEqual({ ok: true, ignored: true });
	});
});

describe("sessions and turnstile", () => {
	it("rejects chat without a signed session", async () => {
		for (const session of ["made-up", `${crypto.randomUUID()}.9999999999.deadbeef`, undefined]) {
			const res = await exports.default.fetch("https://lookout.test/api/brain", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ session, text: "START" }),
			});
			expect(res.status).toBe(401);
		}
	});

	it("rejects a fake Turnstile token", async () => {
		const res = await exports.default.fetch("https://lookout.test/api/session", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ turnstile: "XXXX.DUMMY.TOKEN.XXXX" }),
		});
		expect(res.status).toBe(403);
	});

	it("verifies its own sessions and rejects tampering and expiry", async () => {
		const { session } = await signSession(env.HASH_SECRET);
		expect(await verifySession(env.HASH_SECRET, session)).toMatch(/^[0-9a-f-]{36}$/);
		const flipped = `${session.slice(0, -1)}${session.endsWith("0") ? "1" : "0"}`;
		expect(await verifySession(env.HASH_SECRET, flipped)).toBeNull();
		expect(await verifySession("other-secret", session)).toBeNull();
		const old = await signSession(env.HASH_SECRET, crypto.randomUUID(), -10);
		expect(await verifySession(env.HASH_SECRET, old.session)).toBeNull();
	});
});

describe("abuse limits", () => {
	it("rate-limits one browser session", async () => {
		const s = await newSession();
		let last = 200;
		for (let i = 0; i < 27; i++) {
			const res = await exports.default.fetch("https://lookout.test/api/brain", {
				method: "POST",
				headers: { "Content-Type": "application/json", "CF-Connecting-IP": `10.0.0.${i}` },
				body: JSON.stringify({ session: s, text: "HELP" }),
			});
			last = res.status;
		}
		expect(last).toBe(429);
	});
});

describe("ip buckets", () => {
	it("groups IPv6 by /64 and keeps IPv4 whole", () => {
		expect(ipBucket("203.0.113.9")).toBe("203.0.113.9");
		expect(ipBucket("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
		expect(ipBucket("2001:db8:1:2:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
		expect(ipBucket("2001:db8::5")).toBe("2001:db8:0:0::/64");
	});
});

describe("logic", () => {
	it("decides from answer-letter probabilities, whatever order the options are in", async () => {
		const d = await decide(
			{ apiKey: "test", model: "zai-org/GLM-5.3-Flash", baseUrl: "https://nebius.test/v1" },
			"Their reply: cedar roof",
			"What is the roof made of?",
			[
				{ key: "metal", label: "metal" },
				{ key: "wood", label: "wood shake" },
				{ key: "none", label: "not mentioned" },
			],
			3,
		);
		expect(d.answer).toBe("wood");
		expect(d.probability).toBeCloseTo(1, 5); // 0.9 on the letter, renormalised over letters
		expect(d.coverage).toBeCloseTo(0.9, 5);
	});

	it("spots a reply that is the model thinking aloud", () => {
		expect(
			looksLikeReasoning("The user is asking about plants near the house. Keep under 320 chars."),
		).toBe(true);
		expect(looksLikeReasoning("Key points: gravel. Draft: Keep the first 5 ft clear.")).toBe(true);
		expect(
			looksLikeReasoning(
				"Keep the first 5 ft lean and green: low, irrigated plants. The user manual for your sprinklers helps too.",
			),
		).toBe(false);
	});

	it("drops a greeting the model puts in front of a task", () => {
		expect(stripGreeting("Hi! Quick win for your place: swap the fence.")).toBe(
			"Quick win for your place: swap the fence.",
		);
		expect(stripGreeting("Hey there, your gutters need a clean.")).toBe(
			"Your gutters need a clean.",
		);
		expect(stripGreeting("Your top prep task: clear the first 5 feet.")).toBe(
			"Clear the first 5 feet.",
		);
		expect(stripGreeting("Next up: rake the gutters.")).toBe("Rake the gutters.");
		expect(stripGreeting("Highly flammable mulch should go.")).toBe(
			"Highly flammable mulch should go.",
		);
	});

	it("rates fire weather from humidity and gusts", () => {
		expect(fireLevel(12, 30)).toBe("critical");
		expect(fireLevel(22, 18)).toBe("elevated");
		expect(fireLevel(14, 5)).toBe("elevated");
		expect(fireLevel(60, 30)).toBe("low");
	});

	it("puts the wood shake roof and attached fence first", () => {
		const keys = rankTasks({
			roof: "wood_shake",
			fence_attached: true,
			deck: false,
			trees_30ft: "none",
			vents: "covered",
		}).map((t) => t.key);
		expect(keys.slice(0, 2)).toEqual(["wood_roof", "fence_gate"]);
		expect(keys).not.toContain("deck_under");
		expect(keys).not.toContain("vents");
	});

	it("parses short answers without the model", () => {
		expect(keywordProfile("metal", ["roof"])).toEqual({ roof: "metal" });
		expect(keywordProfile("deck yes, fence no", ["deck", "fence_attached"])).toEqual({
			deck: true,
			fence_attached: false,
		});
		expect(keywordProfile("a few", ["trees_30ft"])).toEqual({ trees_30ft: "few" });
		expect(
			keywordProfile("we have a wood deck but the fence isn't attached", [
				"deck",
				"fence_attached",
			]),
		).toEqual({ deck: true, fence_attached: false });
	});

	it("redacts contact details and street addresses", () => {
		expect(redact("I'm at 123 Oak Street, call +1 (415) 555-0123")).toBe(
			"I'm at [address], call [phone]",
		);
	});
});

describe("scheduled texts", () => {
	// Pacific time in December is UTC-8.
	const SAT_930AM = Date.parse("2026-12-19T17:30:00Z");
	const THU_630PM = Date.parse("2026-12-18T02:30:00Z");
	const THU_11PM = Date.parse("2026-12-18T07:00:00Z");
	const FRI_10AM = Date.parse("2026-12-18T18:00:00Z");

	async function subscriber(): Promise<string> {
		const id = `u_test${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
		await env.DB.prepare(
			`INSERT INTO users (id, state, zip, place, lat, lon, profile, current_task, tz, created_at, updated_at)
			VALUES (?, 'active', '95814', 'Sacramento, CA', 38.58, -121.49, '{}', NULL, 'America/Los_Angeles', 0, 0)`,
		)
			.bind(id)
			.run();
		await env.DB.prepare("INSERT INTO linq_chats (user_id, chat_id, updated_at) VALUES (?, ?, 0)")
			.bind(id, `chat-${id}`)
			.run();
		return id;
	}

	async function queued(id: string) {
		const { results } = await env.DB.prepare(
			"SELECT text, media FROM outbox WHERE user_id = ? ORDER BY id",
		)
			.bind(id)
			.all<{ text: string; media: string | null }>();
		return results;
	}

	it("sends one weekend task with its picture on Saturday morning", async () => {
		const id = await subscriber();
		await runSweep(env.DB, SAT_930AM);
		await runSweep(env.DB, SAT_930AM + 10 * 60_000);
		const texts = await queued(id);
		expect(texts).toHaveLength(1);
		expect(texts[0]?.text).toMatch(/This weekend's fire-prep task/);
		expect(texts[0]?.media).toMatch(/^\/img\/task-.*\.jpg$/);
	});

	it("sends one evening heads-up when tomorrow looks critical", async () => {
		const id = await subscriber();
		await runSweep(env.DB, THU_630PM);
		await runSweep(env.DB, THU_630PM + 30 * 60_000);
		const texts = await queued(id);
		expect(texts).toHaveLength(1);
		expect(texts[0]?.text).toMatch(/Heads-up for tomorrow in Sacramento: humidity down to 12%/);
	});

	it("holds the all-clear until morning, then sends it once", async () => {
		const id = await subscriber();
		await env.DB.prepare("INSERT INTO alerts_sent (user_id, alert_id, created_at) VALUES (?, ?, 0)")
			.bind(id, "https://api.weather.gov/alerts/test-red-flag")
			.run();
		await runSweep(env.DB, THU_11PM);
		expect(await queued(id)).toHaveLength(0);
		await runSweep(env.DB, FRI_10AM);
		await runSweep(env.DB, FRI_10AM + 10 * 60_000);
		const texts = await queued(id);
		expect(texts).toHaveLength(1);
		expect(texts[0]?.text).toMatch(/warning for Sacramento, CA has ended/);
	});
});

describe("analytics privacy", () => {
	it("keys the analytics id with the secret", async () => {
		const id = await analyticsId("secret-a", "u_123");
		expect(id).toMatch(/^a_[0-9a-f]{24}$/);
		expect(await analyticsId("secret-a", "u_123")).toBe(id);
		expect(await analyticsId("secret-b", "u_123")).not.toBe(id);
	});

	it("never passes message or error text to the observer", async () => {
		const events: unknown[] = [];
		const cfg = {
			apiKey: "k",
			model: "m",
			baseUrl: "https://nebius.invalid/v1",
			trace: { id: "t", sessionId: "a_1" },
			observe: (e: unknown) => events.push(e),
		};
		const realFetch = globalThis.fetch;
		const answers = [
			Response.json({ choices: [{ message: { content: "private answer" } }] }),
			new Response("private error", { status: 400 }),
		];
		globalThis.fetch = async () => answers.shift()!;
		try {
			const ask = () => chat(cfg, [{ role: "user", content: "private question" }]);
			await ask();
			await expect(ask()).rejects.toThrow();
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(events).toHaveLength(2);
		expect(JSON.stringify(events)).not.toContain("private");
		expect(events[1]).toMatchObject({ error: "http_400" });
	});
});
