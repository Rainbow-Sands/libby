// The session ledger as the recap and world update read it, shortened to fit
// a token budget. A long session read in parts has a ledger several times the
// size of a single pass's (every part extracts in full), which is right for
// the stored ledger but more than a small context can hold beside the answer.
// Nothing here calls a model: the ledger loses detail in a fixed order, least
// useful to a writer first, until it fits.

import type { SessionLedger } from "@rainbot/db";
import { estimateTokens } from "./context-budget.ts";

// Shortens text to at most `max` characters, at the end of a sentence when
// one ends past half of that, else at a word.
export function shorten(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const head = trimmed.slice(0, max);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentence >= max / 2) return head.slice(0, sentence + 1);
  const word = head.lastIndexOf(" ");
  return `${head.slice(0, word > 0 ? word : max).trimEnd()}…`;
}

// Every `count` items spread evenly over the list, first and last kept.
export function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  if (count <= 1) return items.slice(0, Math.max(0, count));
  const step = (items.length - 1) / (count - 1);
  return Array.from({ length: count }, (_, i) => items[Math.round(i * step)]);
}

export interface DigestOptions {
  // Keep other spellings (heardAs): the world update turns them into aliases
  // and name corrections. The recap has no use for them.
  spellings?: boolean;
  // Names of entities and threads whose notes stay whole (up to
  // FOCUS_NOTE_CHARS): a world update batch's own pages.
  focus?: Set<string>;
}

const FOCUS_NOTE_CHARS = 800;

function shortened(
  ledger: SessionLedger,
  note: number,
  event: number,
  quotes: number,
  spellings: boolean,
  focus: Set<string> | undefined,
): SessionLedger {
  const noteFor = (name: string, text: string) =>
    shorten(text, focus?.has(name) ? Math.max(note, FOCUS_NOTE_CHARS) : note);
  return {
    events: ledger.events.map((e) => ({ ...e, summary: shorten(e.summary, event) })),
    entities: ledger.entities.map((e) => ({
      ...e,
      heardAs: spellings ? e.heardAs : [],
      note: noteFor(e.name, e.note),
    })),
    loot: ledger.loot.map((item) => ({ ...item, note: shorten(item.note, note / 2) })),
    threads: ledger.threads.map((t) => ({ ...t, note: noteFor(t.title, t.note) })),
    quotes: spread(ledger.quotes, quotes).map((q) => ({ ...q, context: "" })),
    rulings: ledger.rulings.map((r) => ({ ...r, ruling: shorten(r.ruling, 150) })),
    uncertainties: [],
    leftOff: ledger.leftOff,
  };
}

// The ledger as JSON in the first of these forms that fits `budget` tokens:
// 1. indented, as a ledger that fits has always been sent;
// 2. compact;
// 3. without uncertainties, quote context and (unless kept) other spellings;
// 4. notes and events shortened, at most 24 quotes;
// 5. shorter still, at most 12 quotes;
// 6. then events thinned evenly, down to 24 of them.
// The last form tried when none fits.
export function ledgerForPrompt(
  ledger: SessionLedger,
  budget: number,
  options: DigestOptions = {},
): string {
  const spellings = options.spellings ?? false;
  const focus = options.focus;
  const fits = (text: string) => estimateTokens(text) <= budget;
  const pretty = JSON.stringify(ledger, null, 2);
  if (fits(pretty)) return pretty;
  const forms = [
    JSON.stringify(ledger),
    JSON.stringify(
      shortened(
        ledger,
        Number.POSITIVE_INFINITY,
        Number.POSITIVE_INFINITY,
        Number.POSITIVE_INFINITY,
        spellings,
        focus,
      ),
    ),
    JSON.stringify(shortened(ledger, 240, 240, 24, spellings, focus)),
  ];
  for (const form of forms) if (fits(form)) return form;
  const short = shortened(ledger, 120, 160, 12, spellings, focus);
  let text = JSON.stringify(short);
  for (let count = short.events.length; !fits(text) && count > 24; ) {
    count = Math.max(24, Math.floor(count * 0.85));
    text = JSON.stringify({ ...short, events: spread(short.events, count) });
  }
  return text;
}
