// What Paddle.js needs to open Paddle's checkout overlay on Libby's own page,
// added to the Content-Security-Policy from kit.csp (svelte.config.js) only
// while billing is configured. Paddle.js loads from cdn.paddle.com, pulls its
// stylesheet from the CDN of its environment (sandbox-cdn.paddle.com in the
// sandbox) along with one inline <style> (its hash below), and frames the
// checkout from buy.paddle.com (sandbox-buy.paddle.com). Paddle's customer
// portal is reached by a plain link, so form-action stays 'self'. Live
// Paddle.js also tries public.profitwell.com (Paddle Retain analytics); it
// stays blocked, and checkout works without it.
// If a new Paddle.js changes its inline <style>, the browser console names the
// new hash.
export const PADDLE_CSP_SOURCES: Record<string, string[]> = {
  "script-src": ["https://cdn.paddle.com"],
  "style-src": [
    "https://cdn.paddle.com",
    "https://sandbox-cdn.paddle.com",
    "'sha256-DZJGI9GW1KarnkjWFGQEtAWrfY4TQZwE9gIsAtq6sTk='",
  ],
  "frame-src": ["https://buy.paddle.com", "https://sandbox-buy.paddle.com"],
};

// The policy with `additions` appended to its directives. A directive the
// policy lacks starts from default-src's sources, which it fell back to.
export function addCspSources(policy: string, additions: Record<string, string[]>): string {
  const directives = policy
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [name = "", ...sources] = part.split(/\s+/);
      return { name: name.toLowerCase(), sources };
    });
  const fallback = directives.find((directive) => directive.name === "default-src")?.sources ?? [];
  for (const [name, sources] of Object.entries(additions)) {
    let directive = directives.find((existing) => existing.name === name);
    if (!directive) {
      directive = { name, sources: [...fallback] };
      directives.push(directive);
    }
    for (const source of sources) {
      if (!directive.sources.includes(source)) directive.sources.push(source);
    }
  }
  return directives.map(({ name, sources }) => [name, ...sources].join(" ")).join("; ");
}

// Whether style-src already allows every inline style: 'unsafe-inline' with no
// nonce or hash beside it, which would switch it off (SvelteKit's dev server).
function allowsInlineStyles(policy: string): boolean {
  const styleSrc = policy
    .split(";")
    .map((part) => part.trim().split(/\s+/))
    .find(([name]) => name?.toLowerCase() === "style-src");
  if (!styleSrc?.includes("'unsafe-inline'")) return false;
  return !styleSrc.some((source) => /^'(nonce|sha256|sha384|sha512)-/.test(source));
}

// Adds Paddle's sources to a response's policy, when it has one.
export function allowPaddle(response: Response): Response {
  const policy = response.headers.get("content-security-policy");
  if (policy) {
    const additions = allowsInlineStyles(policy)
      ? {
          ...PADDLE_CSP_SOURCES,
          "style-src": PADDLE_CSP_SOURCES["style-src"]!.filter((s) => !s.startsWith("'sha")),
        }
      : PADDLE_CSP_SOURCES;
    response.headers.set("content-security-policy", addCspSources(policy, additions));
  }
  return response;
}
