import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

// Unit tests cover plain server modules only, so they run without the
// SvelteKit plugin (and its $app/$env virtual modules) from vite.config.ts.
// `$lib` is the one SvelteKit alias they need; route tests mock
// `$lib/server/env`, the only module that reads `$app` and `$env`.
// The Svelte plugin compiles components and `.svelte.ts` modules: a
// `*.test.ts` renders them on the server, and a `*.client.test.ts` mounts
// them in happy-dom with Svelte's browser runtime.
const shared = {
  plugins: [svelte({ configFile: false as const })],
  resolve: {
    alias: { $lib: fileURLToPath(new URL("./src/lib", import.meta.url)) },
  },
};

export default defineConfig({
  test: {
    projects: [
      {
        ...shared,
        test: {
          name: "server",
          include: ["src/**/*.test.ts"],
          exclude: ["src/**/*.client.test.ts"],
        },
      },
      {
        ...shared,
        resolve: {
          alias: {
            ...shared.resolve.alias,
            // Components read the page from `$app/state`; tests set it.
            "$app/forms": fileURLToPath(new URL("./src/test/app-forms.ts", import.meta.url)),
            "$app/state": fileURLToPath(new URL("./src/test/app-state.svelte.ts", import.meta.url)),
            // A whole page also imports this; its test doesn't navigate.
            "$app/navigation": fileURLToPath(new URL("./src/test/app-stubs.ts", import.meta.url)),
          },
          conditions: ["browser"],
        },
        test: {
          name: "client",
          include: ["src/**/*.client.test.ts"],
          environment: "happy-dom",
        },
      },
    ],
  },
});
