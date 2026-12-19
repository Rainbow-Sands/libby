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

// The path to return to after sign-in, or null (callers then use "/"). Only
// same-site paths, so the login flow cannot be used as an open redirect.
// `returnTo` has already been decoded once (from the query string or cookie).
//
// A browser reads `//host` and `/\host` as another site, and gets there from
// innocent-looking paths too: it drops tabs and newlines (`/<TAB>/host`),
// reads `\` as `/`, and removes dot segments (`/.//host`, `/a/..//host`). So:
// - the input may hold no control character, whitespace or backslash, plain
//   or percent-encoded, no encoded slash at the start, and no `.` or `..`
//   path segment, plain or encoded (Libby's own paths never have one);
// - the result, re-serialised by the same URL parser browsers use, must start
//   with exactly one `/` and resolve to this site, checked again on the way
//   out so nothing the parser changed can slip past.
// oxlint-disable-next-line no-control-regex
const UNSAFE_CHARACTER = /[\u0000-\u0020\u007f-\u009f\s\\]/;

function isSamePath(path: string, origin: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//") || UNSAFE_CHARACTER.test(path)) return false;
  try {
    return new URL(path, origin).origin === origin;
  } catch {
    return false;
  }
}

export function safeReturnTo(returnTo: string | null | undefined, origin: string): string | null {
  let siteOrigin: string;
  try {
    siteOrigin = new URL(origin).origin;
  } catch {
    return null;
  }
  if (!returnTo || !isSamePath(returnTo, siteOrigin)) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(returnTo);
  } catch {
    return null;
  }
  // oxlint-disable-next-line no-control-regex
  if (decoded.startsWith("//") || /[\u0000-\u001f\u007f-\u009f\\]/.test(decoded)) return null;
  // Dot segments in the path, however they are spelled (`%2e`, `.%2E`, ...).
  const path = decodeURIComponent(returnTo.split(/[?#]/, 1)[0]);
  if (path.split("/").some((segment) => segment === "." || segment === "..")) return null;

  const url = new URL(returnTo, siteOrigin);
  const result = url.pathname + url.search + url.hash;
  return isSamePath(result, siteOrigin) ? result : null;
}
