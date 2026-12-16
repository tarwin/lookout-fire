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

// --- GLM on raw completions -----------------------------------------------------------------
// GLM-5.x in chat mode spends its token budget thinking before it answers. Writing the chat
// template by hand and closing the think block gets the answer directly (Nebius cookbook:
// "Jev-style decision model with GLM").

export function isGlm(model: string): boolean {
	return /glm/i.test(model);
}

function glmPrompt(system: string | null, user: string): string {
	return `[gMASK]<sop>${system ? `<|system|>\n${system}` : ""}<|user|>\n${user}<|assistant|>\n</think>`;
}

interface RawCompletion {
	model?: string;
	choices: { text: string; logprobs?: { top_logprobs?: Record<string, number>[] } }[];
	usage?: { completion_tokens?: number };
}

async function rawComplete(
	cfg: NebiusConfig,
	body: Record<string, unknown>,
	timeoutMs = 15_000,
): Promise<{ data: RawCompletion; telemetry: Telemetry }> {
	if (!cfg.apiKey) throw new Error("NEBIUS_API_KEY is not set");
	if (!cfg.model) throw new Error("NEBIUS_MODEL_ID is not set");
	const started = performance.now();
	const res = await fetch(`${cfg.baseUrl ?? DEFAULT_BASE_URL}/completions`, {
		method: "POST",
		headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ model: cfg.model, ...body }),
		signal: AbortSignal.timeout(timeoutMs),
	});
	const latencyMs = Math.round(performance.now() - started);
	if (!res.ok)
		throw new Error(`Nebius request failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
	const data: RawCompletion = await res.json();
	const tokens = data.usage?.completion_tokens;
	return {
		data,
		telemetry: {
			provider: "Nebius Token Factory",
			model: data.model ?? cfg.model,
			latencyMs,
			tokensPerSec: tokens && latencyMs > 0 ? Math.round((tokens / latencyMs) * 1000) : null,
		},
	};
}

/** One reply to a system + user prompt. Uses GLM completions when the model is GLM. */
export async function complete(
	cfg: NebiusConfig,
	system: string,
	user: string,
	opts: { maxTokens?: number; temperature?: number } = {},
): Promise<{ text: string; telemetry: Telemetry }> {
	if (!isGlm(cfg.model)) {
		return chat(
			cfg,
			[
				{ role: "system", content: system },
				{ role: "user", content: user },
			],
			opts,
		);
	}
	const { data, telemetry } = await rawComplete(cfg, {
		prompt: glmPrompt(system, user),
		max_tokens: opts.maxTokens ?? 300,
		temperature: opts.temperature ?? 0.4,
		stop: ["<|user|>", "<|observation|>", "<|system|>"],
	});
	return { text: (data.choices[0]?.text ?? "").trim(), telemetry };
}

export interface Option<K extends string> {
	key: K;
	label: string;
}

export interface Decision<K extends string> {
	answer: K;
	probability: number;
	distribution: Record<K, number>;
	/** Share of probability that landed on a listed letter (vs other tokens). */
	coverage: number;
	telemetry: Telemetry;
}

const LETTERS = "ABCDEFGHIJ";

/**
 * Jev-style decision: list the options as letters, ask for one token, and read the model's
 * probability for each letter. Asked once per rotation of the option order (to cancel position
 * bias), then averaged. Returns the most likely option with its probability.
 */
export async function decide<K extends string>(
	cfg: NebiusConfig,
	state: string,
	question: string,
	options: Option<K>[],
	rotations = 2,
): Promise<Decision<K>> {
	if (options.length < 2 || options.length > LETTERS.length) throw new Error("2-10 options");
	// A slow or failed rotation is dropped; the decision uses whichever rotations came back.
	const attempts = await Promise.allSettled(
		Array.from({ length: Math.min(rotations, options.length) }, (_, r) => {
			const order = options.map((_o, i) => options[(i + r) % options.length] as Option<K>);
			const listing = order.map((o, i) => `${LETTERS[i]}) ${o.label}`).join("\n");
			return rawComplete(
				cfg,
				{
					prompt: glmPrompt(
						null,
						`${state}\n\n${question}\n${listing}\nReply with only the letter.`,
					),
					max_tokens: 1,
					temperature: 0,
					logprobs: 20,
				},
				6_000,
			).then(({ data, telemetry }) => ({ order, data, telemetry }));
		}),
	);
	const runs = attempts.flatMap((a) => (a.status === "fulfilled" ? [a.value] : []));
	if (runs.length === 0) {
		throw (attempts[0] as PromiseRejectedResult | undefined)?.reason ?? new Error("no runs");
	}

	const total = Object.fromEntries(options.map((o) => [o.key, 0])) as Record<K, number>;
	let coverage = 0;
	for (const { order, data } of runs) {
		const top = data.choices[0]?.logprobs?.top_logprobs?.[0] ?? {};
		const mass = Object.fromEntries(options.map((o) => [o.key, 0])) as Record<K, number>;
		let covered = 0;
		for (const [token, lp] of Object.entries(top)) {
			const letter = token.trim().toUpperCase();
			const i = letter.length === 1 ? LETTERS.indexOf(letter) : -1;
			const opt = i >= 0 ? order[i] : undefined;
			if (!opt) continue;
			const p = Math.exp(lp);
			mass[opt.key] += p;
			covered += p;
		}
		coverage += covered / runs.length;
		if (covered > 0) for (const o of options) total[o.key] += mass[o.key] / covered / runs.length;
	}
	if (coverage === 0) throw new Error("model gave no answer letter");
	const answer = options.reduce((best, o) => (total[o.key] > total[best.key] ? o : best)).key;
	const slowest = runs.reduce((a, b) => (b.telemetry.latencyMs > a.telemetry.latencyMs ? b : a));
	return {
		answer,
		probability: total[answer],
		distribution: total,
		coverage,
		telemetry: slowest.telemetry,
	};
}
