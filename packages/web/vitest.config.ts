import { defineConfig } from "vitest/config";

// Unit tests cover plain server modules only, so they run without the
// SvelteKit plugin (and its $app/$env virtual modules) from vite.config.ts.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
  },
});
