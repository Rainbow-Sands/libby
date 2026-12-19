import { configDefaults, defineConfig } from "vitest/config";

// Also runs the tests of the repo-root dev/ scripts (`pnpm dev:setup`), which
// belong to no package; this package's tsconfig typechecks them too.
export default defineConfig({
  test: {
    include: [...configDefaults.include, "../../dev/**/*.test.ts"],
  },
});
