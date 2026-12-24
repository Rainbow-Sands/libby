import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { db } from "./client.ts";
import { RECORDER_PROBLEM_STATES } from "./domain.ts";
import { getKnownSessionIds } from "./recording.ts";
import { getRecorderProblem, saveRecorderProblem } from "./recorder-problems.ts";
import { recorderProblems } from "./schema.ts";
import { countOpenSessionProblems } from "./session-problems.ts";
import { startRecording } from "./testing/fixtures.ts";

const KIND = "recordings-folder";
const age = () =>
  db.update(recorderProblems).set({
    since: sql`${recorderProblems.since} - interval '1 hour'`,
    checkedAt: sql`${recorderProblems.checkedAt} - interval '1 hour'`,
  });

it("keeps since when the bot has had the same trouble, and when it last looked", async () => {
  await saveRecorderProblem(KIND, "fallback");
  await age();
  const before = (await getRecorderProblem(KIND))!;

  await saveRecorderProblem(KIND, "fallback");
  const after = (await getRecorderProblem(KIND))!;
  expect(after).toMatchObject({ state: "fallback", since: before.since });
  expect(after.checkedAt.getTime()).toBeGreaterThan(before.checkedAt.getTime() + 3_000_000);
  expect(Math.abs(Date.now() - after.checkedAt.getTime())).toBeLessThan(60_000);

  await saveRecorderProblem(KIND, "none");
  const worse = (await getRecorderProblem(KIND))!;
  expect(worse.state).toBe("none");
  expect(worse.since).toEqual(worse.checkedAt);
});

it("takes every state, and none that the pages don't know", async () => {
  for (const state of RECORDER_PROBLEM_STATES) {
    await saveRecorderProblem(KIND, state);
    expect(await getRecorderProblem(KIND)).toMatchObject({ state });
  }
  await expect(saveRecorderProblem(KIND, "other" as never)).rejects.toThrow();
});

it("knows which sessions there are", async () => {
  const { sessionId } = await startRecording();
  expect(await getKnownSessionIds([sessionId, "nobody"])).toEqual([sessionId]);
  expect(await getKnownSessionIds([])).toEqual([]);
});

it("counts in the header's badge until all is well", async () => {
  expect(await countOpenSessionProblems()).toBe(0);
  await saveRecorderProblem(KIND, "waiting");
  expect(await countOpenSessionProblems()).toBe(1);
  await saveRecorderProblem(KIND, null);
  expect(await getRecorderProblem(KIND)).toBeNull();
  expect(await countOpenSessionProblems()).toBe(0);
  await saveRecorderProblem(KIND, null);
});
