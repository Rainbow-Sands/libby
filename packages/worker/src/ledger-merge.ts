// Joining the ledgers of a long session's parts into one, and the short notes
// each part passes to the next. No model call: the parts already share
// spellings and thread titles through those notes, so names and titles are
// matched as text.

import { parseElapsed, type SessionLedger } from "@rainbot/db";
import { estimateTokens } from "./context-budget.ts";

// A name or title for matching: lowercase, accents, punctuation and a leading
// article dropped.
export function matchKey(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^(the|a|an) /, "");
}

function words(text: string): Set<string> {
  return new Set(
    matchKey(text)
      .split(" ")
      .filter((word) => word.length > 2),
  );
}

// Share of the smaller sentence's words found in the other.
function overlap(a: string, b: string): number {
  const left = words(a);
  const right = words(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / Math.min(left.size, right.size);
}

function seconds(at: string | null | undefined): number {
  return parseElapsed(at) ?? Number.POSITIVE_INFINITY;
}

function earlier(a: string, b: string): string {
  return seconds(b) < seconds(a) ? b : a;
}

// Notes from several parts, each once, in order.
function joinNotes(notes: string[], separator = " "): string {
  const seen = new Set<string>();
  return notes
    .map((note) => note.trim())
    .filter((note) => {
      const key = matchKey(note);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(separator);
}

type Entity = SessionLedger["entities"][number];
type Thread = SessionLedger["threads"][number];

// Entities are the same when any of their names (name or heardAs) match.
function mergeEntities(lists: Entity[][]): Entity[] {
  const merged: { entity: Entity; notes: string[]; keys: Set<string> }[] = [];
  for (const entity of lists.flat()) {
    const keys = new Set([entity.name, ...entity.heardAs].map(matchKey).filter(Boolean));
    const found = merged.find((entry) => [...keys].some((key) => entry.keys.has(key)));
    if (!found) {
      merged.push({
        entity: { ...entity, heardAs: [...entity.heardAs] },
        notes: [entity.note],
        keys,
      });
      continue;
    }
    const current = found.entity;
    for (const key of keys) found.keys.add(key);
    const names = new Set([current.name, ...current.heardAs].map(matchKey));
    for (const name of [entity.name, ...entity.heardAs]) {
      if (!names.has(matchKey(name))) {
        current.heardAs.push(name);
        names.add(matchKey(name));
      }
    }
    if (current.kind === "other") current.kind = entity.kind;
    current.firstSeenThisSession ||= entity.firstSeenThisSession;
    current.at = earlier(current.at, entity.at);
    found.notes.push(entity.note);
  }
  return merged.map(({ entity, notes }) => ({ ...entity, note: joinNotes(notes) }));
}

// A thread keeps its first part's title and time. It is resolved when the
// last part to mention it resolved it, and otherwise new when any part opened
// it, since it was opened this session.
function mergeThreads(lists: Thread[][]): Thread[] {
  const merged = new Map<string, { thread: Thread; notes: string[]; opened: boolean }>();
  for (const thread of lists.flat()) {
    const key = matchKey(thread.title);
    const found = merged.get(key);
    if (!found) {
      merged.set(key, {
        thread: { ...thread },
        notes: [thread.note],
        opened: thread.status === "new",
      });
      continue;
    }
    found.notes.push(thread.note);
    found.opened ||= thread.status === "new";
    found.thread.status =
      thread.status === "resolved" ? "resolved" : found.opened ? "new" : "advanced";
    found.thread.at = earlier(found.thread.at, thread.at);
  }
  return [...merged.values()].map(({ thread, notes }) => ({ ...thread, note: joinNotes(notes) }));
}

// Events of a later part that repeat one of the previous part's, said again
// because the parts overlap: close in time and mostly the same words.
function isRepeat(event: SessionLedger["events"][number], before: SessionLedger["events"]) {
  return before.some(
    (other) =>
      Math.abs(seconds(other.at) - seconds(event.at)) <= 180 &&
      overlap(other.summary, event.summary) >= 0.6,
  );
}

function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (!k || seen.has(k)) return !k;
    seen.add(k);
    return true;
  });
}

// One ledger from the ledgers of a session's parts, in order. A single part's
// ledger comes back as it is.
export function mergeLedgers(parts: SessionLedger[]): SessionLedger {
  if (parts.length === 1) return parts[0];
  const events: SessionLedger["events"] = [];
  let previous: SessionLedger["events"] = [];
  for (const part of parts) {
    events.push(...part.events.filter((event) => !isRepeat(event, previous)));
    previous = part.events;
  }

  const quotes: SessionLedger["quotes"] = [];
  for (const quote of parts.flatMap((part) => part.quotes)) {
    const key = matchKey(quote.text);
    if (
      quotes.some((kept) => {
        const other = matchKey(kept.text);
        return other === key || other.includes(key) || key.includes(other);
      })
    ) {
      continue;
    }
    quotes.push(quote);
  }

  const loot = new Map<string, SessionLedger["loot"][number] & { notes: string[] }>();
  for (const item of parts.flatMap((part) => part.loot)) {
    const key = matchKey(item.item);
    const found = loot.get(key);
    if (!found) {
      loot.set(key, { ...item, notes: [item.note] });
      continue;
    }
    found.holder = item.holder ?? found.holder;
    found.at = earlier(found.at, item.at);
    found.notes.push(item.note);
  }

  return {
    events: events.toSorted((a, b) => seconds(a.at) - seconds(b.at)),
    entities: mergeEntities(parts.map((part) => part.entities)),
    loot: [...loot.values()].map(({ notes, ...item }) => ({ ...item, note: joinNotes(notes) })),
    threads: mergeThreads(parts.map((part) => part.threads)),
    quotes: quotes.toSorted((a, b) => seconds(a.at) - seconds(b.at)),
    rulings: dedupeBy(
      parts.flatMap((part) => part.rulings),
      (ruling) => matchKey(ruling.ruling),
    ),
    uncertainties: dedupeBy(
      parts.flatMap((part) => part.uncertainties),
      (note) => matchKey(note),
    ),
    leftOff: parts.at(-1)!.leftOff,
  };
}

// What the parts so far established, for the next part's prompt: names with
// their kinds and other spellings, threads, and where the last part ended.
// Kept under `budgetTokens` by dropping other spellings, then the oldest
// names, so the prompt stays the size it was planned for.
export function partNotes(ledger: SessionLedger, budgetTokens: number): string {
  const threads = ledger.threads.map(
    (thread) => `- ${thread.title} (${thread.status}): ${thread.note}`,
  );
  const render = (entities: Entity[], spellings: boolean, threadLines: string[]) =>
    [
      "Names so far:",
      ...(entities.length
        ? entities.map((entity) => {
            const also =
              spellings && entity.heardAs.length
                ? ` (also heard as ${entity.heardAs.join(", ")})`
                : "";
            return `- ${entity.name} [${entity.kind}]${also}`;
          })
        : ["- None"]),
      "",
      "Threads so far:",
      ...(threadLines.length ? threadLines : ["- None"]),
      "",
      `Where the previous part ended: ${ledger.leftOff}`,
    ].join("\n");

  let text = render(ledger.entities, true, threads);
  if (estimateTokens(text) <= budgetTokens) return text;
  const titles = ledger.threads.map((thread) => `- ${thread.title} (${thread.status})`);
  text = render(ledger.entities, false, titles);
  let entities = ledger.entities;
  while (estimateTokens(text) > budgetTokens && entities.length) {
    entities = entities.slice(Math.ceil(entities.length / 10));
    text = render(entities, false, titles);
  }
  return text;
}
