import { describe, expect, test } from "vitest";
import type { RecapSections, SessionLedger } from "@rainbot/db";
import { scoreFixture, type PipelineOutput } from "./checks.ts";
import {
  checkCoverage,
  coverageReport,
  eventHour,
  hourCount,
  middleLost,
  middleVsEnds,
  renderCoverage,
} from "./coverage.ts";
import type { FixtureEvent } from "./fixtures.ts";

const ledger = (parts: Partial<SessionLedger> = {}): SessionLedger => ({
  events: [],
  entities: [],
  loot: [],
  threads: [],
  quotes: [],
  rulings: [],
  uncertainties: [],
  leftOff: "At the docks.",
  gmNotes: [],
  ...parts,
});

const recap = (parts: Partial<RecapSections> = {}): RecapSections => ({
  recap: "",
  leftOff: "",
  openThreads: [],
  loot: [],
  epicMoments: [],
  newFaces: [],
  rulings: [],
  ...parts,
});

const output = (parts: Partial<PipelineOutput> = {}): PipelineOutput => ({
  ledger: null,
  recap: null,
  title: null,
  worldUpdate: null,
  renames: null,
  worldAfter: null,
  proposedLinks: null,
  links: null,
  ...parts,
});

const entity = (name: string, note: string, at: string, firstSeenThisSession = true) => ({
  name,
  kind: "npc" as const,
  heardAs: [],
  firstSeenThisSession,
  note,
  at,
});

const QUOTES: Record<number, string> = {
  1: "Pass the chips before the kraken eats them.",
  2: "Brother, I would hug you but I am upside down.",
  3: "A really bad boyfriend, obviously, every single time.",
  4: "I am not losing anybody else tonight, friends.",
};

// Four hours, an NPC, an event and a quote each; the NPC and event are top.
const events: FixtureEvent[] = [1, 2, 3, 4].flatMap((hour) => [
  {
    id: `npc-${hour}`,
    kind: "npc",
    description: `NPC ${hour}`,
    at: `${hour - 1}:10:00`,
    evidence: "",
    patterns: [`\\bnpc${hour}\\b`],
    top: true,
  },
  {
    id: `event-${hour}`,
    kind: "event",
    description: `Event ${hour}`,
    at: `${hour - 1}:30:00`,
    evidence: "",
    patterns: [`battle ${hour}`],
    top: true,
  },
  {
    id: `quote-${hour}`,
    kind: "quote",
    description: `Quote ${hour}`,
    at: `${hour - 1}:50:00`,
    evidence: "",
    patterns: [],
    quote: { text: QUOTES[hour]!, speaker: "Pip", at: "" },
  },
]);

const FOUR_HOURS = 4 * 3600 + 240;

const fullLedger = () =>
  ledger({
    entities: [1, 2, 3, 4].map((hour) => entity(`Npc${hour}`, "", `${hour - 1}:10:00`)),
    events: [1, 2, 3, 4].map((hour) => ({ at: `${hour - 1}:30:00`, summary: `Battle ${hour}.` })),
    quotes: [1, 2, 3, 4].map((hour) => ({
      speaker: "Pip",
      text: QUOTES[hour]!,
      context: "",
      at: `${hour - 1}:50:00`,
    })),
  });

// The first and last hours fully covered. The middle hours' entries are
// missing, but later and whole-session entries still name their events:
// none of that may count.
const lostInTheMiddle = output({
  ledger: ledger({
    entities: [
      entity("Npc1", "met at the inn", "0:10:00"),
      entity("Npc4", "the priestess", "3:10:00"),
      // Introduced in hour 2, but dated (wrongly) in hour 4.
      entity("Npc2", "a sailor", "3:20:00"),
      // A returning character whose note sums up the session.
      entity("Thorin", "Met npc3 and won battle 3.", "2:15:00", false),
    ],
    events: [
      { at: "0:30:00", summary: "Battle 1 at the tavern." },
      { at: "3:30:00", summary: "Battle 4 in the cave, avenging battle 2." },
    ],
    threads: [{ title: "Battle 3", status: "resolved", note: "Won.", at: "3:40:00" }],
    quotes: [1, 4].map((hour) => ({
      speaker: "Pip",
      text: QUOTES[hour]!,
      context: "",
      at: `${hour - 1}:50:00`,
    })),
    rulings: [{ ruling: `Pip said "${QUOTES[2]}"`, at: "1:50:00" }],
    leftOff: "After battle 2 and battle 3, with npc2 and npc3.",
  }),
  recap: recap({
    recap: "Npc1 led them to battle 1 at the tavern; Npc4 waited for battle 4 in the cave.",
    leftOff: "After battle 2 and battle 3.",
    openThreads: [{ title: "Battle 3", status: "resolved", note: "Npc2 and npc3.", at: null }],
    newFaces: [
      { name: "Npc2", kind: "npc" },
      { name: "Npc3", kind: "npc" },
    ],
  }),
});

describe("hours", () => {
  test("a session counts as its nearest whole number of hours, at least one", () => {
    expect(hourCount(FOUR_HOURS)).toBe(4);
    expect(hourCount(4.6 * 3600)).toBe(5);
    expect(hourCount(20 * 60)).toBe(1);
  });

  test("an event's hour comes from its marker, the last few minutes in the last hour", () => {
    expect(eventHour({ at: "0:59:00" }, 4)).toBe(1);
    expect(eventHour({ at: "1:00:00" }, 4)).toBe(2);
    expect(eventHour({ at: "4:03:00" }, 4)).toBe(4);
  });
});

describe("coverageReport", () => {
  test("counts only entries dated in the event's hour, in its own section", () => {
    const report = coverageReport(events, lostInTheMiddle, FOUR_HOURS);
    expect(report.hours.map((hour) => [hour.hour, hour.from, hour.to, hour.events])).toEqual([
      [1, "0:00:00", "1:00:00", 3],
      [2, "1:00:00", "2:00:00", 3],
      [3, "2:00:00", "3:00:00", 3],
      [4, "3:00:00", "4:04:00", 3],
    ]);
    expect(report.hours.map((hour) => hour.ledger)).toEqual([
      { hit: 3, of: 3 },
      { hit: 0, of: 3 },
      { hit: 0, of: 3 },
      { hit: 3, of: 3 },
    ]);
    expect(report.hours[0]!.sections).toEqual({
      events: { hit: 1, of: 1 },
      entities: { hit: 1, of: 1 },
      quotes: { hit: 1, of: 1 },
    });
  });

  test("a ledger entry a few minutes outside the hour still counts", () => {
    const [event] = events.filter((candidate) => candidate.id === "event-2");
    const at = (time: string) =>
      coverageReport(
        [event!],
        output({ ledger: ledger({ events: [{ at: time, summary: "Battle 2." }] }) }),
        FOUR_HOURS,
      ).events[0]!.ledger;
    expect(at("0:56:00")).toBe(true);
    expect(at("2:05:00")).toBe(true);
    expect(at("0:54:00")).toBe(false);
    expect(at("2:06:00")).toBe(false);
  });

  test("an entity counts only where the session introduces it", () => {
    const [npc] = events;
    const covered = (firstSeen: boolean) =>
      coverageReport(
        [npc!],
        output({ ledger: ledger({ entities: [entity("Npc1", "", "0:10:00", firstSeen)] }) }),
        FOUR_HOURS,
      ).events[0]!.ledger;
    expect(covered(true)).toBe(true);
    expect(covered(false)).toBe(false);
  });

  test("an item counts on its loot entry", () => {
    const item: FixtureEvent = {
      id: "cloak",
      kind: "item",
      description: "Pip takes the cloak",
      at: "0:20:00",
      evidence: "",
      patterns: ["manta[^.]{0,40}pip"],
    };
    const covered = (out: PipelineOutput) => coverageReport([item], out, 3600).events[0]!.ledger;
    const loot = (name: string, holder: string | null, note: string) =>
      output({ ledger: ledger({ loot: [{ item: name, holder, note, at: "0:20:00" }] }) });
    expect(covered(loot("Cloak of the Manta Ray", "Pip Tanglefoot", ""))).toBe(true);
    // The false positive the earlier "pip…cloak" pattern had.
    expect(covered(loot("Rope", null, "Brannoc caught Pip by the cloak."))).toBe(false);
    // In the events section only: not its own section.
    expect(
      covered(
        output({
          ledger: ledger({ events: [{ at: "0:20:00", summary: "The manta cloak went to Pip." }] }),
        }),
      ),
    ).toBe(false);
  });

  test("a quote needs most of its words, a fragment does not count", () => {
    const quote = events.find((event) => event.id === "quote-1")!;
    const said = (text: string) =>
      coverageReport(
        [quote],
        output({
          ledger: ledger({ quotes: [{ speaker: "Pip", text, context: "", at: "0:50:00" }] }),
        }),
        3600,
      ).events[0]!.ledger;
    expect(said("Pass the chips")).toBe(false);
    expect(said(QUOTES[1]!)).toBe(true);
  });

  test("the recap counts its paragraph only, not the side sections", () => {
    const report = coverageReport(events, lostInTheMiddle, FOUR_HOURS);
    expect(report.hours.map((hour) => hour.recap)).toEqual([
      { hit: 2, of: 2 },
      { hit: 0, of: 2 },
      { hit: 0, of: 2 },
      { hit: 2, of: 2 },
    ]);
  });

  test("a stage with no output is not counted", () => {
    const report = coverageReport(events, output({ recap: recap() }), FOUR_HOURS);
    expect(report.ledgerAvailable).toBe(false);
    expect(report.hours[0]!.ledger).toEqual({ hit: 0, of: 0 });
    expect(report.hours[0]!.recap).toEqual({ hit: 0, of: 2 });
  });
});

describe("middleVsEnds", () => {
  test("pools the first and last hours against the rest", () => {
    const report = coverageReport(events, lostInTheMiddle, FOUR_HOURS);
    expect(middleVsEnds(report.hours, (hour) => hour.ledger)).toEqual({
      ends: { hit: 6, of: 6 },
      middle: { hit: 0, of: 6 },
    });
  });

  test("has nothing to compare under three hours", () => {
    const report = coverageReport(events.slice(0, 6), lostInTheMiddle, 2 * 3600);
    expect(middleVsEnds(report.hours, (hour) => hour.ledger)).toBeNull();
  });

  test("one miss among a few events is not the middle falling behind", () => {
    expect(middleLost({ ends: { hit: 8, of: 8 }, middle: { hit: 7, of: 8 } })).toBe(false);
    expect(middleLost({ ends: { hit: 4, of: 4 }, middle: { hit: 3, of: 4 } })).toBe(false);
    expect(middleLost({ ends: { hit: 8, of: 8 }, middle: { hit: 6, of: 8 } })).toBe(true);
    // Two events short, but only 10 points behind.
    expect(middleLost({ ends: { hit: 20, of: 20 }, middle: { hit: 18, of: 20 } })).toBe(false);
    expect(middleLost({ ends: { hit: 0, of: 0 }, middle: { hit: 0, of: 4 } })).toBe(false);
  });
});

describe("checkCoverage", () => {
  test("is empty for a fixture without events", () => {
    expect(checkCoverage(undefined, lostInTheMiddle, FOUR_HOURS)).toEqual({
      checks: [],
      report: null,
    });
  });

  test("fails every-hour and middle checks when the middle drops out", () => {
    const { checks } = checkCoverage(events, lostInTheMiddle, FOUR_HOURS);
    expect(checks.map((check) => [check.id, check.status, check.value])).toEqual([
      ["coverage-ledger", "fail", "6/12, lowest hour 2: 0/3"],
      ["coverage-recap", "fail", "4/8, lowest hour 2: 0/2"],
      ["coverage-middle-ledger", "fail", "middle 0/6 (0%), ends 6/6 (100%)"],
      ["coverage-middle-recap", "fail", "middle 0/4 (0%), ends 4/4 (100%)"],
    ]);
    expect(checks[0]!.details).toContain("hour 2 npc npc-2: NPC 2");
    expect(checks[1]!.details).toEqual([
      "hour 2 npc npc-2: NPC 2",
      "hour 2 event event-2: Event 2",
      "hour 3 npc npc-3: NPC 3",
      "hour 3 event event-3: Event 3",
    ]);
  });

  test("passes when every hour is covered", () => {
    const full = output({
      ledger: fullLedger(),
      recap: recap({
        recap: "Npc1, battle 1. Npc2, battle 2. Npc3, battle 3. Npc4, battle 4.",
      }),
    });
    const { checks } = checkCoverage(events, full, FOUR_HOURS);
    expect(checks.map((check) => check.status)).toEqual(["pass", "pass", "pass", "pass"]);
  });

  test("skips the ledger checks without a ledger", () => {
    const { checks } = checkCoverage(events, output({ recap: recap() }), FOUR_HOURS);
    expect(checks.map((check) => [check.id, check.status])).toEqual([
      ["coverage-ledger", "skip"],
      ["coverage-recap", "fail"],
      ["coverage-middle-ledger", "skip"],
      // Nothing anywhere is not the middle falling behind.
      ["coverage-middle-recap", "pass"],
    ]);
  });

  test("scoreFixture adds the checks and the report", () => {
    const card = scoreFixture("long", lostInTheMiddle, {
      lines: [],
      durationSeconds: FOUR_HOURS,
      members: [],
      world: [],
      expectations: { quotes: [], traps: [], mishearings: [], events },
    });
    expect(card.checks.map((check) => check.id)).toContain("coverage-middle-recap");
    expect(card.coverage?.hours).toHaveLength(4);
  });
});

test("renderCoverage pools repeats into one table with the middle-vs-ends summary", () => {
  const report = coverageReport(events, lostInTheMiddle, FOUR_HOURS);
  const text = renderCoverage("long", [report, report]);
  expect(text).toContain("#### long: key events by hour, pooled over 2 runs");
  expect(text).toContain(
    "| 2 (1:00:00–2:00:00) | 3 | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/6 (0%) | 0/4 (0%) |",
  );
  expect(text).toContain(
    "- Ledger: middle hours 0/12 (0%), first and last 12/12 (100%) (-100 points)",
  );
  expect(text).toContain("- Recap: middle hours 0/8 (0%), first and last 8/8 (100%) (-100 points)");
});
