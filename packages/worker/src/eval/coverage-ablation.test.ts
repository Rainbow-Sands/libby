// The coverage checks must notice a lost hour in real output. On each repeat
// of the committed drowned-bell run:
// - removing one hour's ledger entries (its whole scoring window, five
//   minutes either side) fails that hour;
// - removing one hour's sentences from the recap paragraph fails that hour,
//   even when a sentence from another hour names that hour's people and
//   places again;
// - blanking the recap paragraph fails every hour.

import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { parseElapsed, type SessionLedger } from "@rainbot/db";
import {
  LEDGER_HOUR_TARGET,
  RECAP_HOUR_TARGET,
  eventHour,
  hourCount,
  hourWindow,
  share,
} from "./coverage.ts";
import { loadFixture } from "./fixtures.ts";
import { readFixtureRun, repeatDirs, scoreRun, type FixtureRun } from "./harness.ts";

const RUN = path.join(import.meta.dirname, "..", "..", "eval", "runs", "long-session-qwen4-v2");
const fixture = loadFixture("drowned-bell");
const hours = hourCount(fixture.durationSeconds);
const folders = repeatDirs(RUN, "drowned-bell");
const HOURS = Array.from({ length: hours }, (_, index) => index + 1);

function inWindow(at: string, hour: number): boolean {
  const seconds = parseElapsed(at);
  const window = hourWindow(hour, hours);
  return seconds !== null && seconds >= window.from && seconds <= window.to;
}

// The ledger without the entries the scorer would count for `hour`.
function withoutHour(ledger: SessionLedger, hour: number): SessionLedger {
  const keep = <T extends { at: string }>(entries: T[]) =>
    entries.filter((entry) => !inWindow(entry.at, hour));
  return {
    ...ledger,
    events: keep(ledger.events),
    entities: keep(ledger.entities),
    loot: keep(ledger.loot),
    threads: keep(ledger.threads),
    quotes: keep(ledger.quotes),
    rulings: keep(ledger.rulings),
  };
}

// Sentence ends, not initials: "signed E. Marsh" stays one sentence.
const SENTENCE_BREAK = /(?<!\b[A-Z]\.)(?<=[.!?])\s+/;

// The recap paragraph without the sentences that tell `hour`'s top events.
function paragraphWithoutHour(paragraph: string, hour: number): string {
  const patterns = (fixture.expectations.events ?? [])
    .filter((event) => event.top && eventHour(event, hours) === hour)
    .flatMap((event) => event.patterns.map((pattern) => new RegExp(pattern, "i")));
  return paragraph
    .split(SENTENCE_BREAK)
    .filter((sentence) => !patterns.some((pattern) => pattern.test(sentence)))
    .join(" ");
}

// Sentences from other hours that name a dropped hour's people and places,
// or describe them, without telling its beats: built from the script's own
// later lines (Marla Venn speaks at 3:48, the party leaves through Old
// Tamsin's cellar at 3:47 and Marsh meets Elsie at 3:50), and from the review
// of the plot-beat patterns (the "eel-tattooed" Rusk of hour 2, Tobin's wound
// at sunrise, the hour-4 ritual that echoes what was overheard in hour 2).
const ECHOES: [hour: number, echo: string][] = [
  [1, "Back at the Drowned Lantern, Marla Venn stood the party a round."],
  [
    1,
    "Aboard the Gray Widow they fought the eel-tattooed Rusk and his crew. At sunrise Tobin, his wound still bandaged, hugged his sister.",
  ],
  [
    2,
    "In the cavern Seraphine rang the drowned bell at the new moon to give Mother Brine the last child.",
  ],
  [
    3,
    "They led the children back up through Old Tamsin's cellar, and Councillor Marsh ran down the hill to hug his daughter Elsie.",
  ],
];

function coverage(run: FixtureRun) {
  const card = scoreRun(fixture, run);
  return { card, report: card.coverage! };
}

function status(card: ReturnType<typeof scoreRun>, id: string) {
  return card.checks.find((check) => check.id === id)!.status;
}

// Scoring a whole run takes over a second, and several on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

test("the committed run has all three repeats", () => {
  expect(folders).toHaveLength(3);
});

describe.each(folders.map((folder) => [path.basename(folder), folder]))("%s", (_, folder) => {
  const run = readFixtureRun(folder);

  test.each(HOURS)("removing hour %i's ledger window fails that hour", (hour) => {
    const { card, report } = coverage({ ...run, ledger: withoutHour(run.ledger!, hour) });
    const scored = report.hours[hour - 1]!.ledger;
    expect(share(scored)!, `hour ${hour}: ${scored.hit}/${scored.of}`).toBeLessThan(
      LEDGER_HOUR_TARGET,
    );
    expect(status(card, "coverage-ledger")).toBe("fail");
    if (hour > 1 && hour < hours) expect(status(card, "coverage-middle-ledger")).toBe("fail");
  });

  test.each(HOURS)("removing hour %i's recap sentences fails that hour", (hour) => {
    const recap = { ...run.recap!, recap: paragraphWithoutHour(run.recap!.recap, hour) };
    const { card, report } = coverage({ ...run, recap });
    const scored = report.hours[hour - 1]!.recap;
    expect(share(scored)!, `hour ${hour}: ${scored.hit}/${scored.of}`).toBeLessThan(
      RECAP_HOUR_TARGET,
    );
    expect(status(card, "coverage-recap")).toBe("fail");
  });

  test.each(ECHOES)(
    "a later sentence naming hour %i's people doesn't stand in for it: %s",
    (hour, echo) => {
      const paragraph = `${paragraphWithoutHour(run.recap!.recap, hour)} ${echo}`;
      const { card, report } = coverage({ ...run, recap: { ...run.recap!, recap: paragraph } });
      const scored = report.hours[hour - 1]!.recap;
      expect(share(scored)!, `hour ${hour}: ${scored.hit}/${scored.of}`).toBeLessThan(
        RECAP_HOUR_TARGET,
      );
      expect(status(card, "coverage-recap")).toBe("fail");
    },
  );

  test("blanking the recap paragraph fails every hour", () => {
    const { card, report } = coverage({ ...run, recap: { ...run.recap!, recap: "" } });
    for (const hour of report.hours) {
      expect(share(hour.recap)!, `hour ${hour.hour}`).toBeLessThan(RECAP_HOUR_TARGET);
    }
    expect(status(card, "coverage-recap")).toBe("fail");
  });
});
