import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig(async () => ({
	plugins: [cloudflareTest({ config: true })],
	test: {
		setupFiles: ["./test/migrate.ts"],
		provide: { migrations: await readD1Migrations("migrations") },
	},
}));
