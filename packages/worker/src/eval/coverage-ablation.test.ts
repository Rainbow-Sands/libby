// The coverage checks must notice a lost hour in real output: on each repeat
// of the committed drowned-bell run, removing one hour's ledger entries must
// fail that hour, and blanking the recap paragraph must fail every hour.

import path from "node:path";
import { describe, expect, test } from "vitest";
import { parseElapsed, type SessionLedger } from "@rainbot/db";
import { LEDGER_HOUR_TARGET, RECAP_HOUR_TARGET, hourCount, share } from "./coverage.ts";
import { loadFixture } from "./fixtures.ts";
import { readFixtureRun, repeatDirs, scoreRun, type FixtureRun } from "./harness.ts";

const RUN = path.join(import.meta.dirname, "..", "..", "eval", "runs", "long-session-qwen4-v2");
const fixture = loadFixture("drowned-bell");
const hours = hourCount(fixture.durationSeconds);
const folders = repeatDirs(RUN, "drowned-bell");

function inHour(at: string, hour: number): boolean {
  const seconds = parseElapsed(at);
  if (seconds === null) return false;
  return Math.min(hours, Math.floor(seconds / 3600) + 1) === hour;
}

// The ledger without the entries dated in `hour`.
function withoutHour(ledger: SessionLedger, hour: number): SessionLedger {
  const keep = <T extends { at: string }>(entries: T[]) =>
    entries.filter((entry) => !inHour(entry.at, hour));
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

function coverage(run: FixtureRun) {
  const card = scoreRun(fixture, run);
  return { card, report: card.coverage! };
}

test("the committed run has all three repeats", () => {
  expect(folders).toHaveLength(3);
});

describe.each(folders.map((folder) => [path.basename(folder), folder]))("%s", (_, folder) => {
  const run = readFixtureRun(folder);

  test.each(Array.from({ length: hours }, (__, index) => index + 1))(
    "removing hour %i's ledger entries fails that hour",
    (hour) => {
      const { card, report } = coverage({ ...run, ledger: withoutHour(run.ledger!, hour) });
      const scored = report.hours[hour - 1]!.ledger;
      expect(share(scored)!, `hour ${hour}: ${scored.hit}/${scored.of}`).toBeLessThan(
        LEDGER_HOUR_TARGET,
      );
      expect(card.checks.find((check) => check.id === "coverage-ledger")!.status).toBe("fail");
      if (hour > 1 && hour < hours) {
        expect(card.checks.find((check) => check.id === "coverage-middle-ledger")!.status).toBe(
          "fail",
        );
      }
    },
  );

  test("blanking the recap paragraph fails every hour", () => {
    const { card, report } = coverage({ ...run, recap: { ...run.recap!, recap: "" } });
    for (const hour of report.hours) {
      expect(share(hour.recap)!, `hour ${hour.hour}`).toBeLessThan(RECAP_HOUR_TARGET);
    }
    expect(card.checks.find((check) => check.id === "coverage-recap")!.status).toBe("fail");
  });
});
