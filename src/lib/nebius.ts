// Minimal Nebius Token Factory client (OpenAI-compatible chat completions).
// Every call returns live runtime proof: model, latency and tokens/sec.

export const DEFAULT_BASE_URL = "https://api.tokenfactory.nebius.com/v1";

export interface NebiusConfig {
	apiKey: string;
	model: string;
	baseUrl?: string;
}

export interface Telemetry {
	provider: "Nebius Token Factory";
	model: string;
	latencyMs: number;
	tokensPerSec: number | null;
}

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

interface CompletionResponse {
	model?: string;
	choices: { message: { content: string | null } }[];
	usage?: { completion_tokens?: number };
}

export async function chat(
	cfg: NebiusConfig,
	messages: ChatMessage[],
	opts: { maxTokens?: number; temperature?: number; json?: boolean } = {},
): Promise<{ text: string; telemetry: Telemetry }> {
	if (!cfg.apiKey) throw new Error("NEBIUS_API_KEY is not set");
	if (!cfg.model) throw new Error("NEBIUS_MODEL_ID is not set");

	const started = performance.now();
	const res = await fetch(`${cfg.baseUrl ?? DEFAULT_BASE_URL}/chat/completions`, {
		method: "POST",
		headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			model: cfg.model,
			messages,
			max_tokens: opts.maxTokens ?? 300,
			temperature: opts.temperature ?? 0.4,
			...(opts.json ? { response_format: { type: "json_object" } } : {}),
		}),
	});
	const latencyMs = Math.round(performance.now() - started);
	if (!res.ok)
		throw new Error(`Nebius request failed (${res.status}): ${(await res.text()).slice(0, 300)}`);

	const data: CompletionResponse = await res.json();
	const tokens = data.usage?.completion_tokens;
	return {
		text: (data.choices[0]?.message.content ?? "").trim(),
		telemetry: {
			provider: "Nebius Token Factory",
			model: data.model ?? cfg.model,
			latencyMs,
			tokensPerSec: tokens && latencyMs > 0 ? Math.round((tokens / latencyMs) * 1000) : null,
		},
	};
}

/** Pulls the first JSON object out of a model reply, tolerating code fences or stray text. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const value: unknown = JSON.parse(text.slice(start, end + 1));
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export async function listModels(cfg: Pick<NebiusConfig, "apiKey" | "baseUrl">): Promise<string[]> {
	const res = await fetch(`${cfg.baseUrl ?? DEFAULT_BASE_URL}/models`, {
		headers: { Authorization: `Bearer ${cfg.apiKey}` },
	});
	if (!res.ok) throw new Error(`Listing models failed (${res.status})`);
	const data: { data: { id: string }[] } = await res.json();
	return data.data.map((m) => m.id).sort();
}

export function badge(t: Telemetry): string {
	return `${t.provider} | ${t.model} | ${t.latencyMs} ms | ${t.tokensPerSec ?? "?"} tok/s`;
}
