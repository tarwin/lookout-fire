// Linq Partner API v3: iMessage in and out.
// Inbound: Linq POSTs signed webhooks (Standard Webhooks) to /api/linq/webhook.
// Outbound: replies go to the chat the message came from, so we never store phone numbers.

export const LINQ_BASE_URL = "https://api.linqapp.com/api/partner/v3";
const MAX_SKEW_SEC = 5 * 60;

function b64ToBytes(b64: string): Uint8Array {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function bytesToB64(bytes: Uint8Array): string {
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin);
}

function safeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

async function sign(secret: string, content: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		b64ToBytes(secret.startsWith("whsec_") ? secret.slice(6) : secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(content));
	return bytesToB64(new Uint8Array(sig));
}

/** Standard Webhooks signature header value for a body. Used by tests to forge valid deliveries. */
export async function webhookSignature(
	secret: string,
	id: string,
	timestamp: number,
	body: string,
): Promise<string> {
	return `v1,${await sign(secret, `${id}.${timestamp}.${body}`)}`;
}

/** Checks a delivery's Standard Webhooks signature and freshness. `body` must be the raw text. */
export async function verifyWebhook(
	secret: string,
	headers: Headers,
	body: string,
	nowSec: number = Date.now() / 1000,
): Promise<boolean> {
	const id = headers.get("webhook-id");
	const ts = headers.get("webhook-timestamp");
	const sigHeader = headers.get("webhook-signature");
	if (!secret || !id || !ts || !sigHeader || !/^\d+$/.test(ts)) return false;
	if (Math.abs(nowSec - Number(ts)) > MAX_SKEW_SEC) return false;
	let expected: string;
	try {
		expected = await sign(secret, `${id}.${ts}.${body}`);
	} catch {
		return false; // malformed secret
	}
	return sigHeader.split(" ").some((s) => s.startsWith("v1,") && safeEqual(s.slice(3), expected));
}

export interface InboundMessage {
	eventId: string;
	messageId: string | null;
	chatId: string;
	from: string;
	text: string;
}

interface LinqEvent {
	event_type?: string;
	event_id?: string;
	data?: {
		id?: string;
		direction?: string;
		chat?: { id?: string; is_group?: boolean };
		sender_handle?: { handle?: string; is_me?: boolean };
		parts?: { type?: string; value?: string }[];
	};
}

/** Pulls a one-to-one inbound text out of a webhook event. Anything else returns null. */
export function inboundMessage(event: LinqEvent): InboundMessage | null {
	const d = event.data;
	if (event.event_type !== "message.received" || !event.event_id || !d) return null;
	if (d.direction !== "inbound" || d.chat?.is_group || d.sender_handle?.is_me) return null;
	const chatId = d.chat?.id;
	const from = d.sender_handle?.handle;
	if (!chatId || !from) return null;
	const text = (d.parts ?? [])
		.filter((p) => p.type === "text" && typeof p.value === "string")
		.map((p) => p.value)
		.join("\n")
		.trim();
	return { eventId: event.event_id, messageId: d.id ?? null, chatId, from, text };
}

export class LinqClient {
	constructor(
		private apiKey: string,
		private baseUrl: string = LINQ_BASE_URL,
	) {}

	get configured(): boolean {
		return Boolean(this.apiKey);
	}

	private async call(method: string, path: string, body?: unknown): Promise<Response> {
		const res = await fetch(`${this.baseUrl}${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${this.apiKey}`,
				"Content-Type": "application/json",
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) {
			const detail = (await res.text()).slice(0, 300);
			throw new Error(`Linq ${method} ${path} -> ${res.status}: ${detail}`);
		}
		return res;
	}

	/** One message: an optional image (absolute URL) above the text. */
	async send(
		chatId: string,
		text: string,
		idempotencyKey?: string,
		mediaUrl?: string | null,
	): Promise<void> {
		await this.call("POST", `/chats/${encodeURIComponent(chatId)}/messages`, {
			message: {
				parts: [
					...(mediaUrl ? [{ type: "media", url: mediaUrl }] : []),
					{ type: "text", value: text },
				],
				...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
			},
		});
	}

	/** Tapback on someone's message. Cosmetic, so failures are ignored. */
	async react(messageId: string, type: "love" | "like" = "love"): Promise<void> {
		try {
			await this.call("POST", `/messages/${encodeURIComponent(messageId)}/reactions`, {
				operation: "add",
				type,
			});
		} catch (err) {
			console.warn("reaction failed", err);
		}
	}

	/** Prompts the person to save Scout's name and photo. Needs a prior outbound message. */
	async shareContactCard(chatId: string): Promise<void> {
		try {
			await this.call("POST", `/chats/${encodeURIComponent(chatId)}/share_contact_card`);
		} catch (err) {
			console.warn("contact card share failed", err);
		}
	}

	/** Typing bubbles are cosmetic, so failures are ignored. */
	async typing(chatId: string, on: boolean): Promise<void> {
		try {
			await this.call(on ? "POST" : "DELETE", `/chats/${encodeURIComponent(chatId)}/typing`);
		} catch (err) {
			console.warn("typing indicator failed", err);
		}
	}
}
