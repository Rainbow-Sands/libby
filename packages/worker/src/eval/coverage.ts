// Long-session coverage: for each hour of play, what share of that hour's key
// events (fixture.json's expectations.events) reaches the ledger and the
// recap, and whether the middle hours fall behind the first and last ("lost
// in the middle"). Like the other checks it needs no model, so a saved run can
// be re-scored.
//
// An event counts for the ledger when an entry in the section it belongs to
// matches one of its patterns: an NPC or place in `entities`, an item in
// `entities` or `loot`, an event, quest or death in `events` or `threads`, a
// quote in `quotes` (by its words, as "Memorable quotes captured" matches
// them). "Anywhere" counts a match in any ledger section. For the recap,
// each hour's top events must match a sentence in any recap section (or, for
// a quote, an epic moment's quote).

import { formatElapsed, parseElapsed } from "@rainbot/db";
import { commonWords, QUOTE_MATCH_THRESHOLD, quoteTokens } from "../quotes.ts";
import type { EventKind, FixtureEvent } from "./fixtures.ts";
import type { CheckResult, PipelineOutput } from "./checks.ts";

// Each hour must get this share of its events into the ledger, and this share
// of its top events into the recap.
export const LEDGER_HOUR_TARGET = 0.8;
export const RECAP_HOUR_TARGET = 0.5;
// The middle hours fail when their share is more than this below the ends'.
export const MIDDLE_GAP_LIMIT = 0.2;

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
  ledgerAnywhere: boolean | null;
  recap: boolean | null;
}

export interface HourCoverage {
  hour: number;
  from: string;
  to: string;
  events: number;
  // Events in their own ledger section, by section and in all.
  sections: Record<LedgerSection, Tally>;
  ledger: Tally;
  ledgerAnywhere: Tally;
  // Top events in the recap.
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

function ledgerTexts(output: PipelineOutput): Record<LedgerSection | "other", string[]> {
  const ledger = output.ledger!;
  return {
    events: [
      ...ledger.events.map((event) => event.summary),
      ...ledger.threads.map((thread) => `${thread.title} — ${thread.note}`),
    ],
    entities: [
      ...ledger.entities.map((entity) => `${entity.name} — ${entity.note}`),
      ...ledger.loot.map((item) => `${item.item} — ${item.holder ?? ""} — ${item.note}`),
    ],
    quotes: ledger.quotes.map((quote) => quote.text),
    other: [
      ...ledger.quotes.map((quote) => `${quote.speaker} — ${quote.context}`),
      ...ledger.rulings.map((ruling) => ruling.ruling),
      ...ledger.uncertainties,
      ledger.leftOff,
    ],
  };
}

function recapTexts(output: PipelineOutput): { texts: string[]; quotes: string[] } {
  const recap = output.recap!;
  return {
    texts: [
      recap.recap,
      recap.leftOff,
      ...recap.openThreads.map((thread) => `${thread.title} — ${thread.note}`),
      ...recap.loot.map((item) => `${item.item} — ${item.holder ?? ""} — ${item.note}`),
      ...recap.epicMoments.map((moment) => `${moment.description} — ${moment.speaker ?? ""}`),
      ...recap.newFaces.map((face) => face.name),
      ...recap.rulings.map((ruling) => ruling.ruling),
    ],
    quotes: recap.epicMoments.flatMap((moment) => (moment.quote ? [moment.quote] : [])),
  };
}

export function eventCoverage(
  event: FixtureEvent,
  output: PipelineOutput,
  hours: number,
): EventCoverage {
  let ledger: boolean | null = null;
  let anywhere: boolean | null = null;
  if (output.ledger) {
    const texts = ledgerTexts(output);
    const section = EVENT_SECTION[event.kind];
    ledger =
      section === "quotes" ? quoteHit(event, texts.quotes) : patternsHit(event, texts[section]);
    anywhere =
      ledger ||
      quoteHit(event, texts.quotes) ||
      patternsHit(event, [...texts.events, ...texts.entities, ...texts.other]);
  }
  let recap: boolean | null = null;
  if (output.recap) {
    const { texts, quotes } = recapTexts(output);
    recap = quoteHit(event, quotes) || patternsHit(event, texts);
  }
  return {
    id: event.id,
    kind: event.kind,
    description: event.description,
    hour: eventHour(event, hours),
    top: event.top ?? false,
    ledger,
    ledgerAnywhere: anywhere,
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
    const anywhere = tally();
    const recap = tally();
    for (const event of mine) {
      add(sections[EVENT_SECTION[event.kind]], event.ledger);
      add(ledger, event.ledger);
      add(anywhere, event.ledgerAnywhere);
      if (event.top) add(recap, event.recap);
    }
    return {
      hour,
      from: formatElapsed(index * 3600),
      to: hour === count ? formatElapsed(durationSeconds) : formatElapsed(hour * 3600),
      events: mine.length,
      sections,
      ledger,
      ledgerAnywhere: anywhere,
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
  return result(
    id,
    label,
    gap > MIDDLE_GAP_LIMIT ? "fail" : "pass",
    `middle ${percent(split.middle)}, ends ${percent(split.ends)}`,
    gap > MIDDLE_GAP_LIMIT
      ? [`The middle hours are ${Math.round(gap * 100)} points below the first and last`]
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
  const recapLabel = "Top events in the recap, every hour";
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
      ledgerAnywhere: pool((hour) => hour.ledgerAnywhere),
      recap: pool((hour) => hour.recap),
    };
  });
  const runs = reports.length;
  const rows = hours.map(
    (hour) =>
      `| ${hour.hour} (${hour.from}–${hour.to}) | ${hour.events} | ${percent(hour.sections.events)} | ${percent(hour.sections.entities)} | ${percent(hour.sections.quotes)} | ${percent(hour.ledger)} | ${percent(hour.ledgerAnywhere)} | ${percent(hour.recap)} |`,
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
    "| Hour | Key events | Ledger events & threads | Ledger entities & loot | Ledger quotes | Ledger, own section | Ledger, anywhere | Recap, top events |",
    "|---|---|---|---|---|---|---|---|",
    ...rows,
    "",
    summary("Ledger", (hour) => hour.ledger),
    summary("Recap", (hour) => hour.recap),
  ].join("\n");
}
