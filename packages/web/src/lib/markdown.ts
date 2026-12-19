import { Marked, type Tokens } from "marked";

// Recaps, detailed records and Ask Libby answers are model-written, and their
// inputs include transcripts and member edits, so their markdown is untrusted.
// Every markdown-to-HTML path for {@html} goes through this instance: raw HTML
// in the markdown is shown as text, and links and images are written here with
// a URL from safeUrl, fully escaped, so the browser reads exactly the URL that
// was checked. marked escapes all other text itself.

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

// marked keeps character references in link destinations as written. These
// are the named ones a URL plausibly uses; any other `&name;` stays as it is
// and, being escaped on output, stays literal in the browser too.
const NAMED_REFERENCES: Record<string, string> = {
  amp: "&",
  apos: "'",
  colon: ":",
  comma: ",",
  equals: "=",
  gt: ">",
  lowbar: "_",
  lpar: "(",
  lt: "<",
  nbsp: "\u00a0",
  NewLine: "\n",
  num: "#",
  percnt: "%",
  period: ".",
  plus: "+",
  quest: "?",
  quot: '"',
  rpar: ")",
  semi: ";",
  sol: "/",
  Tab: "\t",
};

function codePoint(value: number): string {
  return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : "\ufffd";
}

function decodeReferences(text: string): string {
  return text.replace(
    /&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z][A-Za-z0-9]*));?/g,
    (match, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
      if (hex) return codePoint(parseInt(hex, 16));
      if (decimal) return codePoint(parseInt(decimal, 10));
      return (name && NAMED_REFERENCES[name]) ?? match;
    },
  );
}

const ALLOWED_SCHEME = /^(https?|mailto):/i;

// The URL a link or image may use, or null to drop it. Character references
// are decoded and every ASCII control character and space removed (browsers
// ignore tabs and newlines anywhere in a URL, and leading or trailing
// controls). What is left must be an http(s) or mailto URL, or a same-site
// path, query or fragment. Anything else with a scheme (javascript:, data:,
// vbscript:, ...), anything whose scheme part still holds `&`, `%` or `\`, and
// protocol-relative `//host` URLs are refused.
export function safeUrl(raw: string): string | null {
  // oxlint-disable-next-line no-control-regex
  const decoded = decodeReferences(raw).replace(/[\u0000-\u0020\u007f]/g, "");
  // Browsers read `\` as `/` in web URLs, so `/\host` is protocol-relative too.
  if (/^[/\\]{2}/.test(decoded) || decoded.startsWith("\\")) return null;
  let url: string;
  try {
    url = encodeURI(decoded).replace(/%25/g, "%");
  } catch {
    return null;
  }
  if (ALLOWED_SCHEME.test(url)) return url;
  const schemePart = url.split(/[/?#]/, 1)[0];
  return /[:&%\\]/.test(schemePart) ? null : url;
}

// An image may load only from https or the site itself: the page's
// Content-Security-Policy (img-src 'self' https: blob:) blocks the rest, which
// would show as a broken image. safeUrl still allows http: and mailto: for
// links, so images with those are dropped here and show their alt text.
// http: is not upgraded to https: because that would fetch a URL nobody
// wrote, from a host that may serve something else there or nothing at all.
function imageUrl(raw: string): string | null {
  const url = safeUrl(raw);
  if (url === null || /^(?!https:)[a-z][a-z0-9+.-]*:/i.test(url)) return null;
  return url;
}

export const safeMarked = new Marked({
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }: Tokens.Link) {
      const text = this.parser.parseInline(tokens);
      const url = safeUrl(href);
      if (url === null) return text;
      const titleAttribute = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(url)}"${titleAttribute}>${text}</a>`;
    },
    image({ href, title, text, tokens }: Tokens.Image) {
      const alt = tokens ? this.parser.parseInline(tokens, this.parser.textRenderer) : text;
      const url = imageUrl(href);
      if (url === null) return escapeHtml(alt);
      const titleAttribute = title ? ` title="${escapeHtml(title)}"` : "";
      return `<img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}"${titleAttribute}>`;
    },
  },
});

export function renderMarkdown(markdown: string): string {
  return safeMarked.parse(markdown, { async: false });
}
