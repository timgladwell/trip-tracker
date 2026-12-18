import { defineConfig } from "vitest/config";

// Plain Node tests (scripts/, no Workers runtime). The Workers config in
// vitest.config.ts excludes test/node/**.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/node/**/*.test.ts"],
  },
});
