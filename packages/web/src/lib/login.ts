// The login link for a page: after Discord sign-in the callback returns to the
// same path and query. Server loads pass only those (SvelteKit forbids reading
// the hash there; the browser keeps it across the redirect). Links rendered in
// the browser pass `page.url` with `withHash`, so #at-… anchors survive too.
export function loginHref(
  url: Pick<URL, "pathname" | "search"> & { hash?: string },
  { withHash = false } = {},
): string {
  const hash = withHash ? (url.hash ?? "") : "";
  return `/auth/login?returnTo=${encodeURIComponent(url.pathname + url.search + hash)}`;
}
