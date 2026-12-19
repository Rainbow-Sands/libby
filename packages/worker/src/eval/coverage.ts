// Long-session coverage: for each hour of play, what share of that hour's key
// events (fixture.json's expectations.events) reaches the ledger and the
// recap, and whether the middle hours fall behind the first and last ("lost
// in the middle"). Like the other checks it needs no model, so a saved run can
// be re-scored.
//
// An event counts for the ledger only when an entry dated inside its hour
// (give or take HOUR_MARGIN_SECONDS) in the section it belongs to matches one
// of its patterns: an NPC or place in `entities` it introduces
// (firstSeenThisSession), an item in `loot` or such an entity, an event,
// quest or death in `events` or `threads`, a quote in `quotes` (by its words,
// as "Memorable quotes captured" matches them). So an hour whose entries are
// missing scores nothing, however often later entries or whole-session
// entity notes mention its events. For the recap, each hour's top events must
// match a sentence of the recap paragraph itself: the side sections (where we
// left off, open threads, new faces…) list things whatever happened when.

import { formatElapsed, parseElapsed } from "@rainbot/db";
import { commonWords, QUOTE_MATCH_THRESHOLD, quoteTokens } from "../quotes.ts";
import type { EventKind, FixtureEvent } from "./fixtures.ts";
import type { CheckResult, PipelineOutput } from "./checks.ts";

// Each hour must get this share of its events into the ledger, and this share
// of its top events into the recap.
export const LEDGER_HOUR_TARGET = 0.8;
export const RECAP_HOUR_TARGET = 0.5;
// The middle hours fail when their share is more than this below the ends',
// and that gap is worth at least MIDDLE_MIN_SHORTFALL events, so one miss
// among a few events is not "lost in the middle".
export const MIDDLE_GAP_LIMIT = 0.2;
export const MIDDLE_MIN_SHORTFALL = 2;
// How far outside its hour a ledger entry's time may fall and still count.
export const HOUR_MARGIN_SECONDS = 5 * 60;

export type LedgerSection = "events" | "entities" | "quotes";

export const EVENT_SECTION: Record<EventKind, LedgerSection> = {
  npc: "entities",
  place: "entities",
  item: "entities",
  event: "events",
  quest: "events",
  death: "events",
  quote: "quotes",
};

export interface Tally {
  hit: number;
  of: number;
}

export interface EventCoverage {
  id: string;
  kind: EventKind;
  description: string;
  hour: number;
  top: boolean;
  // Null when the stage it needs produced nothing.
  ledger: boolean | null;
  recap: boolean | null;
}

export interface HourCoverage {
  hour: number;
  from: string;
  to: string;
  events: number;
  // Events in their own ledger section, dated in the hour, by section and in all.
  sections: Record<LedgerSection, Tally>;
  ledger: Tally;
  // Top events in the recap paragraph.
  recap: Tally;
}

export interface CoverageReport {
  hours: HourCoverage[];
  events: EventCoverage[];
  ledgerAvailable: boolean;
  recapAvailable: boolean;
}

const tally = (): Tally => ({ hit: 0, of: 0 });

function add(into: Tally, hit: boolean | null): void {
  if (hit === null) return;
  into.of++;
  if (hit) into.hit++;
}

export function share({ hit, of }: Tally): number | null {
  return of ? hit / of : null;
}

export function percent(value: Tally): string {
  const ratio = share(value);
  return ratio === null ? "—" : `${value.hit}/${value.of} (${Math.round(ratio * 100)}%)`;
}

// How many whole hours the session counts as: a 4 h 4 min session is four,
// and its last few minutes belong to hour four.
export function hourCount(durationSeconds: number): number {
  return Math.max(1, Math.round(durationSeconds / 3600));
}

export function eventHour(event: Pick<FixtureEvent, "at">, hours: number): number {
  const seconds = parseElapsed(event.at) ?? 0;
  return Math.min(hours, Math.floor(seconds / 3600) + 1);
}

function patternsHit(event: FixtureEvent, texts: string[]): boolean {
  const patterns = event.patterns.map((pattern) => new RegExp(pattern, "i"));
  return texts.some((text) => patterns.some((pattern) => pattern.test(text)));
}

function quoteHit(event: FixtureEvent, quotes: string[]): boolean {
  if (!event.quote) return false;
  const words = quoteTokens(event.quote.text);
  return quotes.some((text) => {
    const said = quoteTokens(text);
    return said.length > 0 && commonWords(words, said) / words.length >= QUOTE_MATCH_THRESHOLD;
  });
}

export interface TimedText {
  at: string;
  text: string;
}

// The ledger's dated entries by section. Entities count only where the
// session introduces them, since a returning one's `at` and note can be
// about any part of the session.
export function ledgerEntries(output: PipelineOutput): Record<LedgerSection, TimedText[]> {
  const ledger = output.ledger!;
  return {
    events: [
      ...ledger.events.map((event) => ({ at: event.at, text: event.summary })),
      ...ledger.threads.map((thread) => ({
        at: thread.at,
        text: `${thread.title} — ${thread.note}`,
      })),
    ],
    entities: [
      ...ledger.entities
        .filter((entity) => entity.firstSeenThisSession)
        .map((entity) => ({ at: entity.at, text: `${entity.name} — ${entity.note}` })),
      ...ledger.loot.map((item) => ({
        at: item.at,
        text: `${item.item} — ${item.holder ?? ""} — ${item.note}`,
      })),
    ],
    quotes: ledger.quotes.map((quote) => ({ at: quote.at, text: quote.text })),
  };
}

// The seconds an hour's entries may be dated in.
export function hourWindow(hour: number, hours: number): { from: number; to: number } {
  return {
    from: (hour - 1) * 3600 - HOUR_MARGIN_SECONDS,
    to: hour === hours ? Number.POSITIVE_INFINITY : hour * 3600 + HOUR_MARGIN_SECONDS,
  };
}

export function eventCoverage(
  event: FixtureEvent,
  output: PipelineOutput,
  hours: number,
): EventCoverage {
  const hour = eventHour(event, hours);
  let ledger: boolean | null = null;
  if (output.ledger) {
    const window = hourWindow(hour, hours);
    const section = EVENT_SECTION[event.kind];
    const entries = ledgerEntries(output)[section];
    const texts = entries
      .filter((entry) => {
        const seconds = parseElapsed(entry.at);
        return seconds !== null && seconds >= window.from && seconds <= window.to;
      })
      .map((entry) => entry.text);
    ledger = section === "quotes" ? quoteHit(event, texts) : patternsHit(event, texts);
  }
  let recap: boolean | null = null;
  if (output.recap) {
    const paragraph = output.recap.recap;
    recap = event.quote ? quoteHit(event, [paragraph]) : patternsHit(event, [paragraph]);
  }
  return {
    id: event.id,
    kind: event.kind,
    description: event.description,
    hour,
    top: event.top ?? false,
    ledger,
    recap,
  };
}

export function coverageReport(
  events: FixtureEvent[],
  output: PipelineOutput,
  durationSeconds: number,
): CoverageReport {
  const count = hourCount(durationSeconds);
  const covered = events.map((event) => eventCoverage(event, output, count));
  const hours: HourCoverage[] = Array.from({ length: count }, (_, index) => {
    const hour = index + 1;
    const mine = covered.filter((event) => event.hour === hour);
    const sections = { events: tally(), entities: tally(), quotes: tally() };
    const ledger = tally();
    const recap = tally();
    for (const event of mine) {
      add(sections[EVENT_SECTION[event.kind]], event.ledger);
      add(ledger, event.ledger);
      if (event.top) add(recap, event.recap);
    }
    return {
      hour,
      from: formatElapsed(index * 3600),
      to: hour === count ? formatElapsed(durationSeconds) : formatElapsed(hour * 3600),
      events: mine.length,
      sections,
      ledger,
      recap,
    };
  });
  return {
    hours,
    events: covered,
    ledgerAvailable: output.ledger !== null,
    recapAvailable: output.recap !== null,
  };
}

function sum(tallies: Tally[]): Tally {
  return tallies.reduce((total, next) => ({ hit: total.hit + next.hit, of: total.of + next.of }), {
    hit: 0,
    of: 0,
  });
}

// The first and last hours against the rest. Null without a middle hour.
export function middleVsEnds(
  hours: HourCoverage[],
  pick: (hour: HourCoverage) => Tally,
): { ends: Tally; middle: Tally } | null {
  if (hours.length < 3) return null;
  return {
    ends: sum([pick(hours[0]!), pick(hours.at(-1)!)]),
    middle: sum(hours.slice(1, -1).map(pick)),
  };
}

// Whether the middle hours fell behind: more than MIDDLE_GAP_LIMIT below
// the ends' share, and at least MIDDLE_MIN_SHORTFALL events short of it.
export function middleLost(split: { ends: Tally; middle: Tally }): boolean {
  if (!split.ends.of || !split.middle.of) return false;
  const gap = share(split.ends)! - share(split.middle)!;
  const shortfall = share(split.ends)! * split.middle.of - split.middle.hit;
  return gap > MIDDLE_GAP_LIMIT && shortfall >= MIDDLE_MIN_SHORTFALL - 1e-9;
}

function result(
  id: string,
  label: string,
  status: CheckResult["status"],
  value: string,
  details: string[],
): CheckResult {
  return { id, label, status, value, details };
}

function lowest(hours: HourCoverage[], pick: (hour: HourCoverage) => Tally): string {
  const scored = hours.filter((hour) => pick(hour).of > 0);
  if (!scored.length) return "";
  const worst = scored.reduce((low, hour) => (share(pick(hour))! < share(pick(low))! ? hour : low));
  return `, lowest hour ${worst.hour}: ${pick(worst).hit}/${pick(worst).of}`;
}

function gapCheck(
  id: string,
  label: string,
  report: CoverageReport,
  pick: (hour: HourCoverage) => Tally,
): CheckResult {
  const split = middleVsEnds(report.hours, pick);
  if (!split || !split.ends.of || !split.middle.of) {
    return result(id, label, "skip", "—", ["Fewer than three hours with events"]);
  }
  const gap = share(split.ends)! - share(split.middle)!;
  const shortfall = share(split.ends)! * split.middle.of - split.middle.hit;
  const lost = middleLost(split);
  return result(
    id,
    label,
    lost ? "fail" : "pass",
    `middle ${percent(split.middle)}, ends ${percent(split.ends)}`,
    lost
      ? [
          `The middle hours are ${Math.round(gap * 100)} points below the first and last, ${Number(shortfall.toFixed(1))} events short`,
        ]
      : [],
  );
}

// The four coverage checks. None when the fixture lists no events.
export function checkCoverage(
  events: FixtureEvent[] | undefined,
  output: PipelineOutput,
  durationSeconds: number,
): { checks: CheckResult[]; report: CoverageReport | null } {
  if (!events?.length) return { checks: [], report: null };
  const report = coverageReport(events, output, durationSeconds);
  const missed = (stage: "ledger" | "recap", topOnly: boolean) =>
    report.events
      .filter((event) => (!topOnly || event.top) && event[stage] === false)
      .map((event) => `hour ${event.hour} ${event.kind} ${event.id}: ${event.description}`);
  const ledgerLabel = "Key events in the ledger, every hour";
  const recapLabel = "Top events in the recap paragraph, every hour";
  const ledgerTotal = sum(report.hours.map((hour) => hour.ledger));
  const recapTotal = sum(report.hours.map((hour) => hour.recap));
  const everyHour = (pick: (hour: HourCoverage) => Tally, target: number) =>
    report.hours.every((hour) => pick(hour).of === 0 || share(pick(hour))! >= target);
  const checks = [
    report.ledgerAvailable
      ? result(
          "coverage-ledger",
          ledgerLabel,
          everyHour((hour) => hour.ledger, LEDGER_HOUR_TARGET) ? "pass" : "fail",
          `${ledgerTotal.hit}/${ledgerTotal.of}${lowest(report.hours, (hour) => hour.ledger)}`,
          missed("ledger", false),
        )
      : result("coverage-ledger", ledgerLabel, "skip", "—", ["No ledger"]),
    report.recapAvailable
      ? result(
          "coverage-recap",
          recapLabel,
          everyHour((hour) => hour.recap, RECAP_HOUR_TARGET) ? "pass" : "fail",
          `${recapTotal.hit}/${recapTotal.of}${lowest(report.hours, (hour) => hour.recap)}`,
          missed("recap", true),
        )
      : result("coverage-recap", recapLabel, "skip", "—", ["No recap"]),
    report.ledgerAvailable
      ? gapCheck(
          "coverage-middle-ledger",
          "Middle hours keep up in the ledger",
          report,
          (hour) => hour.ledger,
        )
      : result("coverage-middle-ledger", "Middle hours keep up in the ledger", "skip", "—", [
          "No ledger",
        ]),
    report.recapAvailable
      ? gapCheck(
          "coverage-middle-recap",
          "Middle hours keep up in the recap",
          report,
          (hour) => hour.recap,
        )
      : result("coverage-middle-recap", "Middle hours keep up in the recap", "skip", "—", [
          "No recap",
        ]),
  ];
  return { checks, report };
}

// ── Rendering ───────────────────────────────────────────────────────────────

// The hour-by-hour table over one or more repeats, each cell pooled across
// them, then the middle-against-ends summary.
export function renderCoverage(fixture: string, reports: CoverageReport[]): string {
  if (!reports.length) return "";
  const hours = reports[0]!.hours.map((first, index) => {
    const all = reports.map((report) => report.hours[index]!);
    const pool = (pick: (hour: HourCoverage) => Tally) => sum(all.map(pick));
    return {
      ...first,
      sections: {
        events: pool((hour) => hour.sections.events),
        entities: pool((hour) => hour.sections.entities),
        quotes: pool((hour) => hour.sections.quotes),
      },
      ledger: pool((hour) => hour.ledger),
      recap: pool((hour) => hour.recap),
    };
  });
  const runs = reports.length;
  const rows = hours.map(
    (hour) =>
      `| ${hour.hour} (${hour.from}–${hour.to}) | ${hour.events} | ${percent(hour.sections.events)} | ${percent(hour.sections.entities)} | ${percent(hour.sections.quotes)} | ${percent(hour.ledger)} | ${percent(hour.recap)} |`,
  );
  const summary = (name: string, pick: (hour: HourCoverage) => Tally) => {
    const split = middleVsEnds(hours, pick);
    if (!split || !split.ends.of || !split.middle.of)
      return `- ${name}: no middle hours to compare`;
    const gap = Math.round((share(split.middle)! - share(split.ends)!) * 100);
    return `- ${name}: middle hours ${percent(split.middle)}, first and last ${percent(split.ends)} (${gap >= 0 ? "+" : ""}${gap} points)`;
  };
  return [
    `#### ${fixture}: key events by hour${runs > 1 ? `, pooled over ${runs} runs` : ""}`,
    "",
    "| Hour | Key events | Ledger events & threads | Ledger new entities & loot | Ledger quotes | Ledger, all | Recap paragraph, top events |",
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
    summary("Ledger", (hour) => hour.ledger),
    summary("Recap", (hour) => hour.recap),
  ].join("\n");
}
