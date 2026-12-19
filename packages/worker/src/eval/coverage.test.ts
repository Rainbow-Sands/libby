import { describe, expect, test } from "vitest";
import type { RecapSections, SessionLedger } from "@rainbot/db";
import { scoreFixture, type PipelineOutput } from "./checks.ts";
import {
  checkCoverage,
  coverageReport,
  eventHour,
  hourCount,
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

const entity = (name: string, note: string) => ({
  name,
  kind: "npc" as const,
  heardAs: [],
  firstSeenThisSession: true,
  note,
  at: "0:10:00",
});

const QUOTES: Record<number, string> = {
  1: "Pass the chips before the kraken eats them.",
  2: "Brother, I would hug you but I am upside down.",
  3: "A really bad boyfriend, obviously, every single time.",
  4: "I am not losing anybody else tonight, friends.",
};

// Four hours, an NPC, an event and a quote each; the event is the top one.
const events: FixtureEvent[] = [1, 2, 3, 4].flatMap((hour) => [
  {
    id: `npc-${hour}`,
    kind: "npc",
    description: `NPC ${hour}`,
    at: `${hour - 1}:10:00`,
    evidence: "",
    patterns: [`\\bnpc${hour}\\b`],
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
    patterns: [`quip ${hour}`],
    quote: { text: QUOTES[hour]!, speaker: "Pip", at: "" },
  },
]);

const FOUR_HOURS = 4 * 3600 + 240;

// The first and last hours fully covered; the middle ones missing their NPC
// and event, the event left out of the recap, and hour 2's quote only in
// another section.
const lostInTheMiddle = output({
  ledger: ledger({
    entities: [entity("Npc1", "met at the inn"), entity("Npc4", "the priestess")],
    events: [
      { at: "0:30:00", summary: "Battle 1 at the tavern." },
      { at: "3:30:00", summary: "Battle 4 in the cave." },
    ],
    quotes: [1, 3, 4].map((hour) => ({
      speaker: "Pip",
      text: QUOTES[hour]!,
      context: "",
      at: "0:00:00",
    })),
    rulings: [{ ruling: "Pip's quip 2 counts as a bardic insult.", at: "1:50:00" }],
  }),
  recap: recap({
    recap: "After battle 1 at the tavern the party fought on until battle 4 in the cave.",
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
  test("counts each event in its own ledger section, per hour", () => {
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
      { hit: 1, of: 3 },
      { hit: 3, of: 3 },
    ]);
    expect(report.hours[0]!.sections).toEqual({
      events: { hit: 1, of: 1 },
      entities: { hit: 1, of: 1 },
      quotes: { hit: 1, of: 1 },
    });
    // Hour 2's quip is in a ruling, not among the quotes: anywhere, not its own section.
    expect(report.hours[1]!.ledgerAnywhere).toEqual({ hit: 1, of: 3 });
    expect(report.hours.map((hour) => hour.recap)).toEqual([
      { hit: 1, of: 1 },
      { hit: 0, of: 1 },
      { hit: 0, of: 1 },
      { hit: 1, of: 1 },
    ]);
  });

  test("an entity matches on its name or note, an item on its loot entry", () => {
    const item: FixtureEvent = {
      id: "cloak",
      kind: "item",
      description: "Pip takes the cloak",
      at: "0:20:00",
      evidence: "",
      patterns: ["pip[^.]{0,40}cloak"],
    };
    const covered = (out: PipelineOutput) => coverageReport([item], out, 3600).events[0]!.ledger;
    expect(
      covered(
        output({
          ledger: ledger({
            loot: [{ item: "Cloak of the Manta Ray", holder: "Pip", note: "", at: "0:20:00" }],
          }),
        }),
      ),
    ).toBe(false);
    expect(
      covered(
        output({
          ledger: ledger({
            loot: [{ item: "Cloak", holder: "Pip", note: "Pip took the cloak.", at: "0:20:00" }],
          }),
        }),
      ),
    ).toBe(true);
    // In the events section only: not its own section.
    expect(
      covered(
        output({ ledger: ledger({ events: [{ at: "0:20:00", summary: "Pip took the cloak." }] }) }),
      ),
    ).toBe(false);
  });

  test("a quote needs most of its words; an epic moment's quote counts for the recap", () => {
    const quote = events.find((event) => event.id === "quote-1")!;
    const fragment = output({
      ledger: ledger({
        quotes: [{ speaker: "Pip", text: "Pass the chips", context: "", at: "0:50:00" }],
      }),
      recap: recap({
        epicMoments: [
          {
            description: "Pip's line",
            quote: QUOTES[1]!,
            speaker: "Pip",
            at: "0:50:00",
          },
        ],
      }),
    });
    const [covered] = coverageReport([quote], fragment, 3600).events;
    expect(covered!.ledger).toBe(false);
    expect(covered!.recap).toBe(true);
  });

  test("a stage with no output is not counted", () => {
    const report = coverageReport(events, output({ recap: recap() }), FOUR_HOURS);
    expect(report.ledgerAvailable).toBe(false);
    expect(report.hours[0]!.ledger).toEqual({ hit: 0, of: 0 });
    expect(report.hours[0]!.recap).toEqual({ hit: 0, of: 1 });
  });
});

describe("middleVsEnds", () => {
  test("pools the first and last hours against the rest", () => {
    const report = coverageReport(events, lostInTheMiddle, FOUR_HOURS);
    expect(middleVsEnds(report.hours, (hour) => hour.ledger)).toEqual({
      ends: { hit: 6, of: 6 },
      middle: { hit: 1, of: 6 },
    });
  });

  test("has nothing to compare under three hours", () => {
    const report = coverageReport(events.slice(0, 6), lostInTheMiddle, 2 * 3600);
    expect(middleVsEnds(report.hours, (hour) => hour.ledger)).toBeNull();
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
      ["coverage-ledger", "fail", "7/12, lowest hour 2: 0/3"],
      ["coverage-recap", "fail", "2/4, lowest hour 2: 0/1"],
      ["coverage-middle-ledger", "fail", "middle 1/6 (17%), ends 6/6 (100%)"],
      ["coverage-middle-recap", "fail", "middle 0/2 (0%), ends 2/2 (100%)"],
    ]);
    expect(checks[0]!.details).toContain("hour 2 npc npc-2: NPC 2");
    expect(checks[1]!.details).toEqual([
      "hour 2 event event-2: Event 2",
      "hour 3 event event-3: Event 3",
    ]);
  });

  test("passes when every hour is covered", () => {
    const full = output({
      ledger: ledger({
        entities: [1, 2, 3, 4].map((hour) => entity(`Npc${hour}`, "")),
        events: [1, 2, 3, 4].map((hour) => ({ at: "0:00:00", summary: `Battle ${hour}.` })),
        quotes: [1, 2, 3, 4].map((hour) => ({
          speaker: "Pip",
          text: QUOTES[hour]!,
          context: "",
          at: "0:00:00",
        })),
      }),
      recap: recap({ recap: "Battle 1. Battle 2. Battle 3. Battle 4." }),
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
    "| 2 (1:00:00–2:00:00) | 3 | 0/2 (0%) | 0/2 (0%) | 0/2 (0%) | 0/6 (0%) | 2/6 (33%) | 0/2 (0%) |",
  );
  expect(text).toContain(
    "- Ledger: middle hours 2/12 (17%), first and last 12/12 (100%) (-83 points)",
  );
  expect(text).toContain("- Recap: middle hours 0/4 (0%), first and last 4/4 (100%) (-100 points)");
});
