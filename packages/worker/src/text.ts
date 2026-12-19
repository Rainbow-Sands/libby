// Post-processing shared by the Postgres worker and the standalone test script.

// Models often wrap a markdown response in a ```markdown … ``` fence despite
// being asked for raw markdown. Unwrap it, but only when the whole response is a
// single fenced block, so genuine internal code blocks are left untouched.
export function stripCodeFence(text: string): string {
  const match = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text.trim());
  return match ? match[1].trim() : text;
}

// TITLE_SYSTEM asks for "under 10 words".
export const TITLE_MAX_WORDS = 9;

// Words a cut title should not end on ("The Road to").
const DANGLING = new Set(
  "a an the of to in on at by for from with into and or but nor as than that its their his her our".split(
    " ",
  ),
);

function unquote(value: string): string {
  return value
    .trim()
    .replace(/^["'`*]+|["'`*]+$/g, "")
    .trim();
}

// A word without punctuation, for spotting dangling words and lone dashes.
function bareWord(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
}

// Models sometimes wrap a title in quotes, label it, add a second line or run
// long despite being told not to. Keep the first line, unquoted and unlabeled,
// and cut it to TITLE_MAX_WORDS words without leaving a dangling "of the" or
// trailing punctuation.
export function normalizeTitle(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  const title = unquote(unquote(line).replace(/^title\s*:\s*/i, ""));
  const words = title.split(/\s+/).filter(Boolean);
  if (words.length <= TITLE_MAX_WORDS) return title;
  const kept = words.slice(0, TITLE_MAX_WORDS);
  while (kept.length > 1) {
    const last = bareWord(kept.at(-1)!);
    if (last && !DANGLING.has(last)) break;
    kept.pop();
  }
  return kept.join(" ").replace(/[\s,;:\u2014\u2013-]+$/u, "");
}
