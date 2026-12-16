import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { keywordProfile } from "../src/lib/profile.ts";
import { ipBucket, redact } from "../src/lib/privacy.ts";
import { rankTasks } from "../src/lib/tasks.ts";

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
		const s = `test-${crypto.randomUUID()}`;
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
		const s = `test-${crypto.randomUUID()}`;
		await say(s, "START");
		await say(s, "call me at 415-555-0123 or me@example.com");
		const res = await exports.default.fetch("https://lookout.test/api/turns");
		const { turns }: { turns: { text: string; who: string }[] } = await res.json();
		const all = turns.map((t) => t.text).join("\n");
		expect(all).not.toMatch(/555-0123|example\.com/);
		expect(turns.every((t) => t.who.startsWith("u_"))).toBe(true);
	});
});

describe("abuse limits", () => {
	it("rate-limits one browser session", async () => {
		const s = `test-${crypto.randomUUID()}`;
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
