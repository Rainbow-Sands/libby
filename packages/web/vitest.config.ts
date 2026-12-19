import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Unit tests cover plain server modules only, so they run without the
// SvelteKit plugin (and its $app/$env virtual modules) from vite.config.ts.
// `$lib` is the one SvelteKit alias they need; route tests mock
// `$lib/server/env`, the only module that reads `$app` and `$env`.
export default defineConfig({
  resolve: {
    alias: { $lib: fileURLToPath(new URL("./src/lib", import.meta.url)) },
  },
  test: {
    include: ["src/**/*.test.ts"],
  },
});
