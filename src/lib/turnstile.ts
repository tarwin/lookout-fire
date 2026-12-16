// Cloudflare Turnstile verification and signed chat sessions.
// Browser -> Turnstile token -> POST /api/session -> siteverify here -> signed session.
// Every /api/brain call must carry a valid signed session, so sessions can't be invented.

export const TURNSTILE_ACTION = "chat";
const SESSION_TTL_SEC = 12 * 60 * 60;

export async function verifyTurnstile(opts: {
	secret: string;
	token: unknown;
	ip: string | null;
	hostnames: string;
	action?: string;
}): Promise<boolean> {
	const expectedHostnames = new Set(
		opts.hostnames
			.split(",")
			.map((h) => h.trim())
			.filter(Boolean),
	);
	const token = opts.token;
	if (
		!opts.secret ||
		typeof token !== "string" ||
		token.length === 0 ||
		token.length > 2048 ||
		expectedHostnames.size === 0
	) {
		return false;
	}

	let result: { success?: boolean; action?: string; hostname?: string; "error-codes"?: string[] };
	try {
		const body = new URLSearchParams({ secret: opts.secret, response: token });
		if (opts.ip) body.set("remoteip", opts.ip);
		const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body,
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) return false;
		result = await res.json();
	} catch (err) {
		console.error("siteverify failed", err);
		return false; // fail closed
	}
	const ok =
		result.success === true &&
		result.action === (opts.action ?? TURNSTILE_ACTION) &&
		typeof result.hostname === "string" &&
		expectedHostnames.has(result.hostname);
	if (!ok) {
		console.warn("turnstile rejected", {
			success: result.success,
			action: result.action,
			hostname: result.hostname,
			errors: result["error-codes"],
			expected: [...expectedHostnames],
		});
	}
	return ok;
}

async function hmac(secret: string, data: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
	return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Session token: "<id>.<expiresAtSec>.<hmac>". */
export async function signSession(
	secret: string,
	id: string = crypto.randomUUID(),
	ttlSec: number = SESSION_TTL_SEC,
): Promise<{ session: string; expiresAt: number }> {
	if (!secret) throw new Error("HASH_SECRET is not set");
	const expiresAt = Math.floor(Date.now() / 1000) + ttlSec;
	const payload = `${id}.${expiresAt}`;
	return { session: `${payload}.${await hmac(`session:${secret}`, payload)}`, expiresAt };
}

/** Returns the session id if the token is genuine and unexpired, otherwise null. */
export async function verifySession(secret: string, token: unknown): Promise<string | null> {
	if (!secret || typeof token !== "string" || token.length > 200) return null;
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	const [id = "", exp = "", sig = ""] = parts;
	if (!/^[0-9a-f-]{36}$/.test(id) || !/^\d+$/.test(exp)) return null;
	if (Number(exp) < Date.now() / 1000) return null;
	const expected = await hmac(`session:${secret}`, `${id}.${exp}`);
	if (expected.length !== sig.length) return null;
	let diff = 0;
	for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
	return diff === 0 ? id : null;
}
