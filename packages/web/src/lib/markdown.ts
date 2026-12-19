import { Marked, type Tokens } from "marked";

// Recaps, detailed records and Ask Libby answers are model-written, and their
// inputs include transcripts and member edits, so their markdown is untrusted.
// Every markdown-to-HTML path for {@html} goes through this instance: raw HTML
// in the markdown is shown as text, and links and images keep only safe URLs.
// marked escapes all other text and attributes itself.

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

// Web, mail and same-site URLs. Anything else with a scheme (javascript:,
// data:, vbscript:, ...) is refused, including schemes split by whitespace or
// control characters, which browsers strip before parsing.
export function isSafeUrl(url: string): boolean {
  // oxlint-disable-next-line no-control-regex
  const trimmed = url.replace(/^[\u0000-\u0020]+/, "");
  if (/^(https?:|mailto:)/i.test(trimmed)) return true;
  const scheme = trimmed.split(/[/?#]/, 1)[0];
  return !scheme.includes(":");
}

export const safeMarked = new Marked({
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text);
    },
    link({ href, tokens }: Tokens.Link) {
      return isSafeUrl(href) ? false : this.parser.parseInline(tokens);
    },
    image({ href, text }: Tokens.Image) {
      return isSafeUrl(href) ? false : escapeHtml(text);
    },
  },
});

export function renderMarkdown(markdown: string): string {
  return safeMarked.parse(markdown, { async: false });
}
