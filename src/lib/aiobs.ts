// PostHog AI Observability: each Nebius request becomes an $ai_generation event, grouped into
// one trace per message and one session per person. Events are personless and keyed by a
// one-way analytics id. Prompt and answer text is never sent: texting DELETE promises to erase
// people's messages, and it can't reach into PostHog. The text is in model_calls and turns.

import { env, waitUntil } from "cloudflare:workers";
import { PostHog } from "posthog-node";
import type { GenerationEvent } from "./nebius.ts";

let client: PostHog | null | undefined;

function posthog(): PostHog | null {
	if (client !== undefined) return client;
	const token = env.POSTHOG_PROJECT_TOKEN;
	if (!token) {
		console.warn(
			"POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured",
		);
		return (client = null);
	}
	// Workers send nothing in the background, so each event is flushed at once, after the reply.
	return (client = new PostHog(token, {
		host: env.POSTHOG_HOST || undefined,
		flushAt: 1,
		flushInterval: 0,
	}));
}

/** Records one model request. Fire-and-forget: never throws and never delays the reply. */
export function observeGeneration(e: GenerationEvent): void {
	try {
		const ph = posthog();
		if (!ph) return;
		ph.captureAi({
			distinctId: e.sessionId,
			event: "$ai_generation",
			properties: {
				$process_person_profile: false,
				$ai_trace_id: e.traceId,
				$ai_session_id: e.sessionId,
				$ai_span_name: e.label,
				$ai_model: e.model,
				$ai_provider: "nebius",
				$ai_base_url: e.baseUrl,
				$ai_request_url: `${e.baseUrl}/${e.endpoint}`,
				$ai_input_tokens: e.inputTokens,
				$ai_output_tokens: e.outputTokens,
				$ai_latency: e.latencyMs / 1000,
				$ai_temperature: e.temperature,
				$ai_max_tokens: e.maxTokens,
				$ai_is_error: e.error !== undefined,
				$ai_error: e.error,
			},
		});
		const flushed = ph.flush().catch((err: unknown) => console.warn("posthog flush failed", err));
		try {
			waitUntil(flushed);
		} catch {
			// Outside a request there is nothing to extend; the flush still runs.
		}
	} catch (err) {
		console.warn("posthog capture failed", err);
	}
}
