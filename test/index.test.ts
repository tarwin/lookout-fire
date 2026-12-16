import "./offline.ts";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { keywordProfile } from "../src/lib/profile.ts";
import { fireLevel } from "../src/lib/fireWeather.ts";
import { ipBucket, redact } from "../src/lib/privacy.ts";
import { rankTasks } from "../src/lib/tasks.ts";
import { signSession, verifySession } from "../src/lib/turnstile.ts";
import { webhookSignature } from "../src/lib/linq.ts";
import { hashPerson } from "../src/lib/privacy.ts";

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

		const done = await say(s, "DONE");
		expect(done.replies.join("\n")).toMatch(/checked off/);

		const stop = await say(s, "STOP");
		expect(stop.replies[0]).toMatch(/unsubscribed/);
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
