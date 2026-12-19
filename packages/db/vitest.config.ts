import { configDefaults, defineConfig } from "vitest/config";

// Unit tests only. The Postgres-backed tests (*.db.test.ts) need a database
// and run with `pnpm test:db` (vitest.db.config.ts).
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "src/**/*.db.test.ts"],
  },
});
