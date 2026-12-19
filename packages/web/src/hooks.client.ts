import { config } from "zod";

// zod checks whether it may compile validators with new Function() the first
// time it builds one in the browser. The Content-Security-Policy (see
// svelte.config.js) has no 'unsafe-eval', so that probe is refused and shows
// up as a CSP violation on every page. Tell zod up front not to try.
config({ jitless: true });
