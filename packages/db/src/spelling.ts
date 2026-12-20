import type { SessionLedger } from "./session-notes.ts";
import type { WorldPageContent, WorldPageDiff, WorldUpdateReport } from "./world.ts";
import { nameKey } from "./world-links.ts";
import type { SessionWorldChanges } from "./world-store.ts";

// A misspelled name corrected everywhere it is written: "Marla Ven" becomes
// "Marla Venn". Matching is by whole words and ignores case, and the
// replacement follows the case of what it replaces, so "MARLA VEN" becomes
// "MARLA VENN" and "holomere" becomes "hollowmere". A fix that only changes
// case matches exactly and writes the right spelling as given. Straight and
// curly apostrophes count as the same, so "O'Rusk" also fixes "O’Rusk".
// Text already spelled right is left alone, even when the right spelling
// contains the wrong one, as "Marla Venn" contains "Marla".

export interface SpellingFix {
  wrong: string;
  right: string;
}

const APOSTROPHES = "'\u2018\u2019\u02BC";
const apostrophe = new RegExp(`[${APOSTROPHES}]`, "gu");
const sameApostrophes = (text: string) => text.replace(apostrophe, "'");

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const caseOnly = (fix: SpellingFix) =>
  sameApostrophes(fix.wrong.trim()).toLowerCase() ===
  sameApostrophes(fix.right.trim()).toLowerCase();

// A fix that only changes an apostrophe, as "O'Rusk" to "O’Rusk", matches
// its apostrophe exactly.
const apostropheOnly = (fix: SpellingFix) =>
  sameApostrophes(fix.wrong.trim()) === sameApostrophes(fix.right.trim());

// Whole words, with any run of spaces between them. A word goes on through
// combining marks and through a hyphen between letters, so fixing "Ven"
// leaves "Ven-Taro" and a decomposed "Veñ" alone. Joined by hyphens, the
// words are matched too, to count what a fix leaves.
function wordsPattern(
  phrase: string,
  flags: string,
  { hyphens = false, exactApostrophes = false } = {},
): RegExp {
  const words = phrase
    .trim()
    .split(/\s+/)
    .map((word) =>
      exactApostrophes
        ? escapeRegExp(word)
        : escapeRegExp(sameApostrophes(word)).replaceAll("'", `[${APOSTROPHES}]`),
    )
    .join("\\s+");
  const before = hyphens ? "[\\p{L}\\p{N}\\p{M}]" : "[\\p{L}\\p{N}\\p{M}]|[\\p{L}\\p{N}\\p{M}]-";
  const after = hyphens ? "[\\p{L}\\p{N}\\p{M}]" : "[\\p{L}\\p{N}\\p{M}]|-[\\p{L}\\p{N}]";
  return new RegExp(`(?<!${before})${words}(?!${after})`, flags);
}

function fixPattern(phrase: string, fix: SpellingFix, hyphens = false): RegExp {
  return wordsPattern(phrase, caseOnly(fix) ? "gu" : "giu", {
    hyphens,
    exactApostrophes: apostropheOnly(fix),
  });
}

export function spellingPattern(fix: SpellingFix): RegExp {
  return fixPattern(fix.wrong, fix);
}

const hasLetters = (text: string) => text.toLowerCase() !== text.toUpperCase();

// The right spelling in the case of the text it replaces, with its
// apostrophes.
export function matchCase(found: string, fix: SpellingFix): string {
  let right = fix.right.trim();
  if (apostropheOnly(fix)) return right;
  const curly = found.match(/[\u2018\u2019\u02BC]/u)?.[0];
  if (curly) right = right.replaceAll("'", curly);
  if (caseOnly(fix) || sameApostrophes(found) === sameApostrophes(fix.wrong.trim())) return right;
  if (hasLetters(found) && found === found.toUpperCase()) return right.toUpperCase();
  if (hasLetters(found) && found === found.toLowerCase()) return right.toLowerCase();
  if (found[0] && found[0] === found[0].toUpperCase() && right[0]) {
    return right[0].toUpperCase() + right.slice(1);
  }
  return right;
}

// How a spelling fix rewrites each match in text: a match inside text already
// spelled right stays as it is, as does one whose case is already right.
export function spellingReplacer(
  text: string,
  fix: SpellingFix,
  hyphens = false,
): (found: string, index: number) => string {
  const right = fix.right.trim();
  const spans = right
    ? [...text.matchAll(fixPattern(right, fix, hyphens))].map(
        (match) => [match.index, match.index + match[0].length] as const,
      )
    : [];
  return (found, index) =>
    spans.some(([start, end]) => index >= start && index + found.length <= end)
      ? found
      : matchCase(found, fix);
}

export function correctSpelling(text: string, fix: SpellingFix): { text: string; count: number } {
  if (!fix.wrong.trim() || !text) return { text, count: 0 };
  const replace = spellingReplacer(text, fix);
  let count = 0;
  const corrected = text.replace(spellingPattern(fix), (found: string, index: number) => {
    const replacement = replace(found, index);
    if (replacement !== found) count++;
    return replacement;
  });
  return { text: corrected, count };
}

export function correctSpellings(
  text: string,
  fixes: readonly SpellingFix[],
): { text: string; count: number } {
  let count = 0;
  for (const fix of fixes) {
    const result = correctSpelling(text, fix);
    text = result.text;
    count += result.count;
  }
  return { text, count };
}

// How often the wrong spelling is still written in text: the matches a fix
// would change, and those it leaves because a hyphen joins them to another
// word, as in "Holomere-born".
export function countSpelling(text: string, fix: SpellingFix): number {
  if (!fix.wrong.trim() || !text) return 0;
  const replace = spellingReplacer(text, fix, true);
  let count = 0;
  for (const match of text.matchAll(fixPattern(fix.wrong, fix, true))) {
    if (replace(match[0], match.index) !== match[0]) count++;
  }
  return count;
}

// The ledger as a reader sees it, with the campaign's spelling fixes applied.
// A ledger is an immutable stored artifact, so fixes are applied when it is
// read. An entity whose name changes keeps the old spelling as heard-as, and
// the possible mishearings stay as written, since they are about what was
// heard.
export function correctLedgerSpelling(
  ledger: SessionLedger,
  fixes: readonly SpellingFix[],
): SessionLedger {
  if (!fixes.length) return ledger;
  const fix = (text: string) => correctSpellings(text, fixes).text;
  const fixNull = (text: string | null) => (text === null ? null : fix(text));
  return {
    events: ledger.events.map((event) => ({ ...event, summary: fix(event.summary) })),
    entities: ledger.entities.map((entity) => {
      const name = fix(entity.name);
      const heardAs =
        name === entity.name || entity.heardAs.includes(entity.name)
          ? entity.heardAs
          : [...entity.heardAs, entity.name];
      return { ...entity, name, heardAs, note: fix(entity.note) };
    }),
    loot: ledger.loot.map((item) => ({
      ...item,
      item: fix(item.item),
      holder: fixNull(item.holder),
      note: fix(item.note),
    })),
    threads: ledger.threads.map((thread) => ({
      ...thread,
      title: fix(thread.title),
      note: fix(thread.note),
    })),
    quotes: ledger.quotes.map((quote) => ({
      ...quote,
      speaker: fix(quote.speaker),
      text: fix(quote.text),
      context: fix(quote.context),
    })),
    rulings: ledger.rulings.map((ruling) => ({ ...ruling, ruling: fix(ruling.ruling) })),
    uncertainties: ledger.uncertainties,
    leftOff: fix(ledger.leftOff),
    gmNotes: ledger.gmNotes.map((note) => ({ ...note, text: fix(note.text) })),
  };
}

// A session's World changes entry as a reader sees it, with the campaign's
// spelling fixes applied. Like ledgers, the stored record is never rewritten.
export function correctWorldChangeSpelling<T extends WorldPageDiff>(
  change: T,
  fixes: readonly SpellingFix[],
): T {
  if (!fixes.length) return change;
  const fix = (text: string) => correctSpellings(text, fixes).text;
  const fixNull = (text: string | null) => (text === null ? null : fix(text));
  const name = fix(change.name);
  return {
    ...change,
    name,
    holder: fixNull(change.holder),
    summary: fixNull(change.summary),
    added: change.added.map((fact) => ({ ...fact, text: fix(fact.text) })),
    superseded: change.superseded.map((fact) => ({ ...fact, text: fix(fact.text) })),
    renamedFrom:
      change.renamedFrom === null || fix(change.renamedFrom) === name
        ? change.renamedFrom
        : fix(change.renamedFrom),
  };
}

// A world update's report as a reader sees it. A name correction keeps what
// was heard, since that is what it is about, and drops out once the fix makes
// the name it means the same as what was heard. Possible duplicates are about
// pages, so their names and reasons take the fixes.
export function correctWorldReportSpelling(
  report: WorldUpdateReport,
  fixes: readonly SpellingFix[],
): WorldUpdateReport {
  if (!fixes.length) return report;
  const fix = (text: string) => correctSpellings(text, fixes).text;
  return {
    ...report,
    possibleDuplicates: report.possibleDuplicates.map((pair) => ({
      first: fix(pair.first),
      second: fix(pair.second),
      reason: fix(pair.reason),
    })),
    nameCorrections: report.nameCorrections.flatMap((correction) => {
      const canonical = fix(correction.canonical);
      return nameKey(canonical) === nameKey(correction.heard) ? [] : [{ ...correction, canonical }];
    }),
  };
}

// A session's World changes, pages and report, with the campaign's spelling
// fixes applied.
export function correctSessionWorldChangesSpelling(
  changes: SessionWorldChanges,
  fixes: readonly SpellingFix[],
): SessionWorldChanges {
  if (!fixes.length) return changes;
  return {
    ...changes,
    report: changes.report && correctWorldReportSpelling(changes.report, fixes),
    pages: changes.pages.map((change) => correctWorldChangeSpelling(change, fixes)),
  };
}

// The renames a session's world update proposed that still need a person: the
// page still exists, has not taken the name since, and nobody took that name
// off it, renamed it away from it or respelled it. Each is shown with the
// page's current name.
export function openProposedRenames(
  proposals: WorldUpdateReport["proposedRenames"],
  pages: readonly {
    slug: string;
    content: Pick<WorldPageContent, "name" | "removed" | "retired">;
  }[],
  fixes: readonly SpellingFix[],
): { page: string; from: string; to: string }[] {
  const bySlug = new Map(pages.map((page) => [page.slug, page.content]));
  return (proposals ?? []).flatMap((proposal) => {
    const content = bySlug.get(proposal.page);
    if (!content) return [];
    const key = nameKey(proposal.to);
    const rejected = [...(content.removed?.names ?? []), ...(content.retired ?? [])].some(
      (name) => nameKey(name) === key,
    );
    if (rejected || nameKey(content.name) === key) return [];
    if (nameKey(correctSpellings(proposal.to, fixes).text) !== key) return [];
    return [{ page: proposal.page, from: content.name, to: proposal.to }];
  });
}
