// Signing in takes two steps, both same-origin until the person chooses to go:
// - `loginHref(url)` is Libby's login page, `/auth/login?returnTo=<path>`.
//   Pages that need a login redirect here. The redirect may end a form
//   submission (the world page's "as of" picker is a GET form), and the
//   policy's form-action 'self' covers every hop of that navigation, so it
//   must not end at discord.com.
// - `discordLoginHref(url)` is `/auth/discord?returnTo=<path>`, which redirects
//   to Discord's OAuth screen. Only plain links point here: the login page's
//   button and the "Log in" links people click themselves.
// After sign-in the callback returns to the same path and query. Server loads
// pass only those (SvelteKit forbids reading the hash there; the browser keeps
// it across the redirect). Links rendered in the browser pass `page.url` with
// `withHash`, so #at-… anchors survive too. A string is taken as the path.
type Here = Pick<URL, "pathname" | "search"> & { hash?: string };

function returnPath(url: Here | string, withHash: boolean): string {
  if (typeof url === "string") return url;
  return url.pathname + url.search + (withHash ? (url.hash ?? "") : "");
}

export function loginHref(url: Here | string, { withHash = false } = {}): string {
  return `/auth/login?returnTo=${encodeURIComponent(returnPath(url, withHash))}`;
}

export function discordLoginHref(url: Here | string, { withHash = false } = {}): string {
  return `/auth/discord?returnTo=${encodeURIComponent(returnPath(url, withHash))}`;
}

// The path to return to after sign-in, or null. Only same-site paths, so the
// login flow cannot be used as an open redirect.
export function safeReturnTo(returnTo: string | null | undefined): string | null {
  if (!returnTo?.startsWith("/") || returnTo.startsWith("//") || returnTo.includes("\\")) {
    return null;
  }
  return returnTo;
}
