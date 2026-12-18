// Gives the test database the same schema as production.
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { inject } from "vite-plus/test";

declare module "vitest" {
	interface ProvidedContext {
		migrations: D1Migration[];
	}
}

await applyD1Migrations(env.DB, inject("migrations"));
