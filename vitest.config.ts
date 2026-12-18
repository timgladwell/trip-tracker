import { configDefaults, defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";

const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: { TEST_MIGRATIONS: migrations, INGEST_TOKEN: "test-token", TEST_RUNS: "on" },
        compatibilityDate: "2026-08-22",
      },
    }),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    exclude: [...configDefaults.exclude, "test/node/**"],
  },
});
