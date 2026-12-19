import type { SessionLedger } from "./session-notes.ts";
import type { WorldPageDiff } from "./world.ts";

// A misspelled name corrected everywhere it is written: "Marla Ven" becomes
// "Marla Venn". Matching is by whole words and ignores case, and the
// replacement follows the case of what it replaces, so "MARLA VEN" becomes
// "MARLA VENN" and "holomere" becomes "hollowmere". A fix that only changes
// case matches exactly and writes the right spelling as given.

export interface SpellingFix {
  wrong: string;
  right: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const caseOnly = (fix: SpellingFix) =>
  fix.wrong.trim().toLowerCase() === fix.right.trim().toLowerCase();

// Whole words, with any run of spaces between them.
function wordsPattern(phrase: string, flags: string): RegExp {
  const words = phrase.trim().split(/\s+/).map(escapeRegExp).join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, flags);
}

export function spellingPattern(fix: SpellingFix): RegExp {
  return wordsPattern(fix.wrong, caseOnly(fix) ? "gu" : "giu");
}

const hasLetters = (text: string) => text.toLowerCase() !== text.toUpperCase();

// The right spelling in the case of the text it replaces.
export function matchCase(found: string, fix: SpellingFix): string {
  const right = fix.right.trim();
  if (caseOnly(fix) || found === fix.wrong.trim()) return right;
  if (hasLetters(found) && found === found.toUpperCase()) return right.toUpperCase();
  if (hasLetters(found) && found === found.toLowerCase()) return right.toLowerCase();
  if (found[0] && found[0] === found[0].toUpperCase() && right[0]) {
    return right[0].toUpperCase() + right.slice(1);
  }
  return right;
}

export function correctSpelling(text: string, fix: SpellingFix): { text: string; count: number } {
  if (!fix.wrong.trim() || !text) return { text, count: 0 };
  let count = 0;
  const corrected = text.replace(spellingPattern(fix), (found) => {
    const replacement = matchCase(found, fix);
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

// How often the wrong spelling is still written in text, leaving out any that
// are part of the right one, as "Ven" is in "Marla Ven" when that is right.
export function countSpelling(text: string, fix: SpellingFix): number {
  if (!fix.wrong.trim() || !text) return 0;
  const masked = fix.right.trim()
    ? text.replace(wordsPattern(fix.right, "gu"), (found) => " ".repeat(found.length))
    : text;
  const pattern = spellingPattern(fix);
  let count = 0;
  for (const found of masked.matchAll(pattern)) {
    if (matchCase(found[0], fix) !== found[0]) count++;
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
