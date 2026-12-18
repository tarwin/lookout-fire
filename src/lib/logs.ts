// PostHog Logs: a dedicated logger for the few lines this module's callers write on purpose.
// Only lines emitted through `log` leave the Worker. console.* output is not exported.
// Uses posthog-node's native logs API (5.65 or later), sent to PostHog Logs over OTLP.

import { env, waitUntil } from "cloudflare:workers";
import { PostHog } from "posthog-node";

type Attributes = Record<string, string | number | boolean>;

let client: PostHog | null | undefined;
let flushing: Promise<void> | null = null;

function logClient(): PostHog | null {
	if (client !== undefined) return client;
	const token = env.POSTHOG_PROJECT_TOKEN;
	if (!token) {
		console.warn(
			"POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes logs to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured",
		);
		return (client = null);
	}
	return (client = new PostHog(token, {
		host: env.POSTHOG_HOST || undefined,
		logs: { serviceName: "lookout-fire" },
	}));
}

/** Sends what was logged once the current tick ends, without holding up the response. */
function scheduleFlush(): void {
	if (flushing || !client) return;
	const sending = client;
	flushing = Promise.resolve()
		.then(() => sending.shutdown(3000)) // shutdown flushes pending logs
		.catch((err: unknown) => console.warn("posthog log flush failed", err))
		.finally(() => {
			// Workers send nothing in the background, so the next line starts a fresh client.
			if (client === sending) client = undefined;
			flushing = null;
		});
	try {
		waitUntil(flushing);
	} catch {
		// Outside a request there is nothing to extend; the flush still runs.
	}
}

function emit(level: "info" | "warn" | "error", message: string, attributes?: Attributes): void {
	try {
		const ph = logClient();
		if (!ph) return;
		ph.logger[level](message, attributes);
		scheduleFlush();
	} catch (err) {
		console.warn("posthog log failed", err);
	}
}

/** Never pass secrets, message text, phone numbers, ZIPs or other user data as attributes. */
export const log = {
	info: (message: string, attributes?: Attributes) => emit("info", message, attributes),
	warn: (message: string, attributes?: Attributes) => emit("warn", message, attributes),
	error: (message: string, attributes?: Attributes) => emit("error", message, attributes),
};
