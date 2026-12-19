// Types for svelte.config.js, so tests can import the config (csp.test.ts).
import type { Config } from "@sveltejs/kit";

declare const config: Config;
export default config;
