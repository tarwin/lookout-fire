// Hashing and redaction so phone numbers, emails and street addresses never reach public pages.

export async function hashPerson(secret: string, raw: string): Promise<string> {
	if (!secret) throw new Error("HASH_SECRET is not set");
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(raw.trim().toLowerCase()),
	);
	const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `u_${hex.slice(0, 24)}`;
}

/** Id for analytics: stable per person, and can't be matched to the stored user id without the secret. */
export async function analyticsId(secret: string, userId: string): Promise<string> {
	return (await hashPerson(secret, `analytics:${userId}`)).replace(/^u_/, "a_");
}

const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const PHONE = /(?:\+?\d[\s().-]*){10,}/g;
const STREET =
	/\b\d{1,6}\s+(?:[A-Za-z0-9.'-]+\s+){0,4}(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|way|ct|court|blvd|boulevard|pl|place|cir|circle|hwy|highway|ter|terrace|pkwy|parkway)\b\.?/gi;

export function redact(text: string): string {
	return text.replace(EMAIL, "[email]").replace(PHONE, "[phone]").replace(STREET, "[address]");
}

/** Rate-limit key for an IP. IPv6 is grouped by /64, since one user usually controls a whole /64. */
export function ipBucket(ip: string): string {
	if (!ip.includes(":")) return ip;
	const [head = "", tail = ""] = ip.split("::");
	const h = head ? head.split(":") : [];
	const t = tail ? tail.split(":") : [];
	const full = ip.includes("::")
		? [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t]
		: h;
	return `${full
		.slice(0, 4)
		.map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""))
		.join(":")}::/64`;
}
