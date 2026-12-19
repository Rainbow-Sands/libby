// Stands in for SvelteKit's `$app/state` in component tests (the client
// project aliases it here): a page whose URL a test can change.
export const page = $state({ url: new URL("http://localhost/") });
