import { defineConfig } from "vitest/config";

// Postgres-backed tests (`pnpm test:db`). TEST_DATABASE_URL names the server
// (see src/testing/db-url.ts). The global setup migrates a template database
// once; each test file gets its own copy, emptied before every test. See
// "Database tests" in AGENTS.md.
export default defineConfig({
  test: {
    include: ["src/**/*.db.test.ts"],
    globalSetup: ["src/testing/db-global-setup.ts"],
    setupFiles: ["src/testing/db-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
