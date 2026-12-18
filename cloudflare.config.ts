import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "lookout-fire",
		compatibilityDate: "2026-12-08",
		entrypoint,
		observability: { enabled: true },
		domains: ["helpscoutlookout.com", "www.helpscoutlookout.com"],
		env: {
			// The id also makes `npm run dev` use the local database that db:migrate:local updates.
			DB: bindings.d1({ id: "882b61cf-c4a0-4458-9950-5d55d5ee7819" }),
			// Absolute origin for images sent in texts.
			PUBLIC_ORIGIN: bindings.text("https://helpscoutlookout.com"),
			NEBIUS_BASE_URL: bindings.text("https://api.tokenfactory.nebius.com/v1"),
			NEBIUS_API_KEY: bindings.secret(),
			NEBIUS_MODEL_ID: bindings.secret(),
			// PostHog AI events and logs. Not secrets: the same public project token is in public/index.html.
			POSTHOG_PROJECT_TOKEN: bindings.text("phc_nHpYE2QNcZysva28dVJ7kycaTnNjPU93nMAyuoxUBKDB"),
			POSTHOG_HOST: bindings.text("https://us.i.posthog.com"),
			HASH_SECRET: bindings.secret(),
			TURNSTILE_SECRET: bindings.secret(),
			LINQ_API_KEY: bindings.secret(),
			LINQ_WEBHOOK_SECRET: bindings.secret(),
			// The public iMessage number, E.164. Set per environment so the page can show it.
			LINQ_NUMBER: bindings.secret(),
			// Comma-separated frontend hostnames accepted from Turnstile siteverify, set per environment:
			// localhost in .dev.vars, the real domain in production.
			TURNSTILE_HOSTNAMES: bindings.secret(),
		},
		// Fire alert sweep every 10 minutes.
		triggers: [triggers.scheduled({ schedule: "*/10 * * * *" })],
	},
});
