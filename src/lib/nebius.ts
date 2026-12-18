// Minimal Nebius Token Factory client (OpenAI-compatible chat completions).
// Every call returns live runtime proof: model, latency and tokens/sec.

export const DEFAULT_BASE_URL = "https://api.tokenfactory.nebius.com/v1";

export interface NebiusConfig {
	apiKey: string;
	model: string;
	baseUrl?: string;
	/** Called once per model request (and once per finished decision), for the call log. */
	log?: (entry: CallLog) => void;
	/** One conversation turn: every model call in it shares the trace id (AI Observability). */
	trace?: { id: string; sessionId: string };
	/** Called once per model request with the generation, for AI Observability. Must never throw. */
	observe?: (event: GenerationEvent) => void;
}

/** One model request, as AI Observability records it. Never add message text: DELETE can't erase it there. */
export interface GenerationEvent {
	traceId: string;
	sessionId: string;
	/** What it was for, e.g. "qa", "task", "decide:fence_attached#1". */
	label: string;
	model: string;
	baseUrl: string;
	/** "chat/completions" or "completions" (GLM raw prompts). */
	endpoint: string;
	inputTokens?: number;
	outputTokens?: number;
	latencyMs: number;
	temperature?: number;
	maxTokens?: number;
	error?: string;
}

function observeGeneration(
	cfg: NebiusConfig,
	e: Omit<GenerationEvent, "traceId" | "sessionId" | "baseUrl">,
): void {
	if (!cfg.observe || !cfg.trace) return;
	try {
		cfg.observe({
			...e,
			traceId: cfg.trace.id,
			sessionId: cfg.trace.sessionId,
			baseUrl: cfg.baseUrl ?? DEFAULT_BASE_URL,
		});
	} catch {
		// Observability must never break a reply.
	}
}

export interface CallLog {
	/** "request": one HTTP call. "decision": the combined result of a decide(). "fallback": keywords used. */
	kind: "request" | "decision" | "fallback";
	/** What it was for, e.g. "decide:fence_attached", "qa", "task". */
	label: string;
	model: string;
	latencyMs: number | null;
	ok: boolean;
	error?: string;
	/** Short result summary: chosen letter and probability, answer, character count. */
	detail?: string;
}

export function logCall(cfg: NebiusConfig, entry: CallLog): void {
	try {
		cfg.log?.(entry);
	} catch {
		// Logging must never break a reply.
	}
}

function errorText(err: unknown): string {
	const e = err as { name?: string; message?: string };
	if (e?.name === "TimeoutError") return "timeout";
	return String(e?.message ?? err).slice(0, 300);
}

/** The kind of failure only, safe to send elsewhere: the full message can quote the request. */
function errorKind(err: unknown): string {
	const text = errorText(err);
	const status = /^Nebius request failed \((\d+)\)/.exec(text)?.[1];
	if (status) return `http_${status}`;
	return text === "timeout" ? "timeout" : "error";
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
	usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export async function chat(
	cfg: NebiusConfig,
	messages: ChatMessage[],
	opts: { maxTokens?: number; temperature?: number; json?: boolean; label?: string } = {},
): Promise<{ text: string; telemetry: Telemetry }> {
	const started = performance.now();
	try {
		const r = await chatOnce(cfg, messages, opts);
		logCall(cfg, {
			kind: "request",
			label: opts.label ?? "chat",
			model: r.telemetry.model,
			latencyMs: r.telemetry.latencyMs,
			ok: true,
			detail: `${r.text.length} chars`,
		});
		return r;
	} catch (err) {
		logCall(cfg, {
			kind: "request",
			label: opts.label ?? "chat",
			model: cfg.model,
			latencyMs: Math.round(performance.now() - started),
			ok: false,
			error: errorText(err),
		});
		observeGeneration(cfg, {
			label: opts.label ?? "chat",
			model: cfg.model,
			endpoint: "chat/completions",
			latencyMs: Math.round(performance.now() - started),
			temperature: opts.temperature ?? 0.4,
			maxTokens: opts.maxTokens ?? 300,
			error: errorKind(err),
		});
		throw err;
	}
}

async function chatOnce(
	cfg: NebiusConfig,
	messages: ChatMessage[],
	opts: { maxTokens?: number; temperature?: number; json?: boolean; label?: string },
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
		signal: AbortSignal.timeout(15_000),
	});
	const latencyMs = Math.round(performance.now() - started);
	if (!res.ok)
		throw new Error(`Nebius request failed (${res.status}): ${(await res.text()).slice(0, 300)}`);

	const data: CompletionResponse = await res.json();
	const tokens = data.usage?.completion_tokens;
	observeGeneration(cfg, {
		label: opts.label ?? "chat",
		model: data.model ?? cfg.model,
		endpoint: "chat/completions",
		inputTokens: data.usage?.prompt_tokens,
		outputTokens: tokens,
		latencyMs,
		temperature: opts.temperature ?? 0.4,
		maxTokens: opts.maxTokens ?? 300,
	});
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

// Instructions go in the user turn, as in the cookbook. With a separate system turn GLM ignored
// the closed think block and wrote its reasoning as the reply in 5 of 8 tries; this way, 0 of 10.
function glmPrompt(system: string | null, user: string): string {
	return `[gMASK]<sop><|user|>\n${system ? `${system}\n\n` : ""}${user}<|assistant|>\n</think>`;
}

/** True when a reply reads like the model thinking aloud rather than answering. */
export function looksLikeReasoning(text: string): boolean {
	return (
		/^(the user|user (is|asks|wants)|okay,? (so|the)|let me|i (need|should) )/i.test(text) ||
		/\b(draft|key points|constraints):/i.test(text) ||
		/\b(under|keep it under|within) \d+ char/i.test(text) ||
		/<\/?think>/i.test(text)
	);
}

interface RawCompletion {
	model?: string;
	choices: { text: string; logprobs?: { top_logprobs?: Record<string, number>[] } }[];
	usage?: { prompt_tokens?: number; completion_tokens?: number };
}

async function rawComplete(
	cfg: NebiusConfig,
	body: Record<string, unknown>,
	label: string,
	timeoutMs = 15_000,
	summarise: (data: RawCompletion) => string = (d) => `${d.choices[0]?.text.length ?? 0} chars`,
): Promise<{ data: RawCompletion; telemetry: Telemetry }> {
	const started = performance.now();
	try {
		const r = await rawCompleteOnce(cfg, body, timeoutMs, label);
		logCall(cfg, {
			kind: "request",
			label,
			model: r.telemetry.model,
			latencyMs: r.telemetry.latencyMs,
			ok: true,
			detail: summarise(r.data),
		});
		return r;
	} catch (err) {
		logCall(cfg, {
			kind: "request",
			label,
			model: cfg.model,
			latencyMs: Math.round(performance.now() - started),
			ok: false,
			error: errorText(err),
		});
		observeGeneration(cfg, {
			label,
			model: cfg.model,
			endpoint: "completions",
			latencyMs: Math.round(performance.now() - started),
			temperature: typeof body.temperature === "number" ? body.temperature : undefined,
			maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
			error: errorKind(err),
		});
		throw err;
	}
}

async function rawCompleteOnce(
	cfg: NebiusConfig,
	body: Record<string, unknown>,
	timeoutMs: number,
	label: string,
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
	observeGeneration(cfg, {
		label,
		model: data.model ?? cfg.model,
		endpoint: "completions",
		inputTokens: data.usage?.prompt_tokens,
		outputTokens: tokens,
		latencyMs,
		temperature: typeof body.temperature === "number" ? body.temperature : undefined,
		maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
	});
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
	opts: { maxTokens?: number; temperature?: number; label?: string } = {},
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
	const body = {
		prompt: glmPrompt(system, user),
		max_tokens: opts.maxTokens ?? 300,
		temperature: opts.temperature ?? 0.4,
		stop: ["<|user|>", "<|observation|>", "<|system|>"],
	};
	const label = opts.label ?? "complete";
	// One retry when Nebius is busy (429) or briefly down (5xx); anything else fails at once.
	const { data, telemetry } = await rawComplete(cfg, body, label, 10_000).catch((err: unknown) => {
		if (!/failed \((429|5\d\d)\)|timeout/i.test(String(err))) throw err;
		return new Promise<void>((r) => setTimeout(r, 400)).then(() =>
			rawComplete(cfg, body, `${label} retry`, 10_000),
		);
	});
	const text = (data.choices[0]?.text ?? "").trim();
	if (looksLikeReasoning(text)) {
		logCall(cfg, {
			kind: "fallback",
			label: opts.label ?? "complete",
			model: cfg.model,
			latencyMs: telemetry.latencyMs,
			ok: false,
			error: "reply looked like reasoning; dropped",
			detail: text.slice(0, 200),
		});
		throw new Error("model reply looked like reasoning");
	}
	return { text, telemetry };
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
	label = "decide",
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
				`${label}#${r + 1}`,
				6_000,
				(d) => {
					const top = Object.entries(d.choices[0]?.logprobs?.top_logprobs?.[0] ?? {}).sort(
						(a, b) => b[1] - a[1],
					)[0];
					const opt = top ? order[LETTERS.indexOf(top[0].trim().toUpperCase())] : undefined;
					return top
						? `top ${JSON.stringify(top[0])}${opt ? `=${opt.key}` : ""} ${Math.exp(top[1]).toFixed(2)}`
						: "no logprobs";
				},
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
	const answer = options.reduce((best, o) => (total[o.key] > total[best.key] ? o : best)).key;
	logCall(cfg, {
		kind: "decision",
		label,
		model: cfg.model,
		latencyMs: Math.max(...runs.map((x) => x.telemetry.latencyMs)),
		ok: coverage > 0,
		...(coverage > 0 ? {} : { error: "model gave no answer letter" }),
		detail: `${answer} ${total[answer].toFixed(2)} | ${options
			.map((o) => `${o.key}:${total[o.key].toFixed(2)}`)
			.join(" ")} | coverage ${coverage.toFixed(2)} | ${runs.length}/${attempts.length} runs`,
	});
	if (coverage === 0) throw new Error("model gave no answer letter");
	const slowest = runs.reduce((a, b) => (b.telemetry.latencyMs > a.telemetry.latencyMs ? b : a));
	return {
		answer,
		probability: total[answer],
		distribution: total,
		coverage,
		telemetry: slowest.telemetry,
	};
}
