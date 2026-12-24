import { beforeEach, describe, expect, it } from "vitest";
import { getAiBusy, listAiBusy, updateAiBusy, type AiBusy } from "./ai-busy.ts";
import { setAiAssignments } from "./ai-settings.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { db } from "./client.ts";
import { waitProcessingRun } from "./processing-runs.ts";
import { clearProcessingRunWait } from "./run-waiting.ts";
import { aiProviders, users } from "./schema.ts";
import { countOpenSessionProblems } from "./session-problems.ts";
import { startRecording, takeRunJob } from "./testing/fixtures.ts";
import { recordWorldUpdateFailure, waitWorldUpdate } from "./world-store.ts";

const T0 = new Date("2026-12-18T20:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
let providerId: string;

function strike(current: AiBusy | null, seconds: number, job: AiBusy["job"] = "recaps"): AiBusy {
  return {
    providerId,
    job,
    baseUrl: "http://gpu.local/v1",
    error: `429 at ${seconds}s`,
    strikes: (current?.strikes ?? 0) + 1,
    holds: current?.holds ?? 0,
    lastRejectedAt: at(seconds),
    heldSince: current?.heldSince ?? null,
    busyUntil: current?.busyUntil ?? null,
    releaseAt: current?.releaseAt ?? null,
    queuedUntil: current?.queuedUntil ?? null,
  };
}

beforeEach(async () => {
  const [row] = await db
    .insert(aiProviders)
    .values({ name: "llama-swap", kind: "openai-compatible", baseUrl: "http://gpu.local/v1" })
    .returning({ id: aiProviders.id });
  providerId = row!.id;
});

describe("a provider's busy row", () => {
  it("is written, read back with every column, and deleted", async () => {
    expect(await getAiBusy(providerId, "recaps")).toBeNull();

    const before = await updateAiBusy(providerId, "recaps", (current) => ({
      next: strike(current, 0),
      result: current,
    }));
    expect(before).toBeNull();
    expect(await getAiBusy(providerId, "recaps")).toEqual({
      providerId,
      job: "recaps",
      baseUrl: "http://gpu.local/v1",
      error: "429 at 0s",
      strikes: 1,
      holds: 0,
      lastRejectedAt: at(0),
      heldSince: null,
      busyUntil: null,
      releaseAt: null,
      queuedUntil: null,
    });

    await updateAiBusy(providerId, "recaps", (current) => ({
      next: {
        ...strike(current, 3),
        holds: 1,
        heldSince: at(3),
        busyUntil: at(18),
        releaseAt: at(18),
        queuedUntil: at(23),
      },
      result: null,
    }));
    expect(await getAiBusy(providerId, "recaps")).toMatchObject({
      strikes: 2,
      holds: 1,
      heldSince: at(3),
      busyUntil: at(18),
      releaseAt: at(18),
      queuedUntil: at(23),
    });
    expect(await listAiBusy()).toEqual([
      expect.objectContaining({
        providerId,
        job: "recaps",
        providerName: "llama-swap",
        strikes: 2,
      }),
    ]);

    const ended = await updateAiBusy(providerId, "recaps", (current) => ({
      next: null,
      result: current,
    }));
    expect(ended).toMatchObject({ heldSince: at(3) });
    expect(await getAiBusy(providerId, "recaps")).toBeNull();
    // Deleting a row that is not there is fine.
    expect(await updateAiBusy(providerId, "recaps", () => ({ next: null, result: "none" }))).toBe(
      "none",
    );
  });

  it("applies changes from many workers one at a time, so every 429 counts", async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        updateAiBusy(providerId, "recaps", (current) => ({
          next: strike(current, index),
          result: null,
        })),
      ),
    );
    expect((await getAiBusy(providerId, "recaps"))?.strikes).toBe(12);
  });

  it("gives each turn to exactly one of the jobs that ask at once", async () => {
    await updateAiBusy(providerId, "recaps", (current) => ({
      next: {
        ...strike(current, 0),
        heldSince: at(0),
        busyUntil: at(15),
        releaseAt: at(15),
        queuedUntil: at(15),
      },
      result: null,
    }));
    const turns = await Promise.all(
      Array.from({ length: 8 }, () =>
        updateAiBusy(providerId, "recaps", (current) => {
          const turn = current!.queuedUntil!;
          return {
            next: { ...current!, queuedUntil: new Date(turn.getTime() + 5000) },
            result: turn.getTime(),
          };
        }),
      ),
    );
    expect(new Set(turns).size).toBe(8);
    expect((await getAiBusy(providerId, "recaps"))?.queuedUntil).toEqual(at(55));
  });

  it("is kept per job, so 429s to one job's requests never hold or clear the other's", async () => {
    await updateAiBusy(providerId, "transcription", (current) => ({
      next: { ...strike(current, 0, "transcription"), heldSince: at(0), busyUntil: at(15) },
      result: null,
    }));

    // Recaps on the same provider see no busy row of theirs.
    expect(await getAiBusy(providerId, "recaps")).toBeNull();
    const seen = await updateAiBusy(providerId, "recaps", (current) => ({
      next: strike(current, 5),
      result: current,
    }));
    expect(seen).toBeNull();

    // Clearing recaps' strike leaves transcription's hold.
    await updateAiBusy(providerId, "recaps", () => ({ next: null, result: null }));
    expect(await getAiBusy(providerId, "transcription")).toMatchObject({
      job: "transcription",
      error: "429 at 0s",
      heldSince: at(0),
    });
    expect(await listAiBusy()).toEqual([
      expect.objectContaining({ providerId, job: "transcription" }),
    ]);
  });

  it("goes with its provider", async () => {
    await updateAiBusy(providerId, "recaps", (current) => ({
      next: strike(current, 0),
      result: null,
    }));
    await db.delete(aiProviders);
    expect(await getAiBusy(providerId, "recaps")).toBeNull();
  });
});

// The defaults: each job named goes to the given provider (the busy one
// unless said otherwise).
async function assign(jobs: Partial<Record<AiBusy["job"], string>>) {
  await db.insert(users).values({ id: "admin-1", username: "admin" }).onConflictDoNothing();
  await setAiAssignments(
    null,
    Object.entries(jobs).map(([job, to]) => ({
      job: job as AiBusy["job"],
      providerId: to,
      model: "qwen",
      reasoningEffort: null,
    })),
    "admin-1",
  );
}

async function heldRun(reason: "transcription_busy" | "recaps_busy") {
  const recording = await startRecording();
  await waitProcessingRun(
    recording.runId,
    await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
    reason,
    "429 Too Many Requests",
    5,
  );
  return recording;
}

async function holding(): Promise<Record<string, boolean>> {
  const rows = await listAiBusy();
  return Object.fromEntries(rows.map((row) => [row.job, row.holding]));
}

describe("whether a busy provider is holding work", () => {
  // A busy period whose hold and every turn it gave out ended `secondsAgo`
  // seconds ago (negative: still ahead), begun and last turned away
  // `rejectedSecondsAgo` seconds ago.
  async function busyFor(job: AiBusy["job"], secondsAgo: number, rejectedSecondsAgo = 60) {
    const ended = new Date(Date.now() - secondsAgo * 1000);
    await updateAiBusy(providerId, job, () => ({
      next: {
        providerId,
        job,
        baseUrl: "http://gpu.local/v1",
        error: "429 Too Many Requests",
        strikes: 2,
        holds: 1,
        lastRejectedAt: new Date(Date.now() - rejectedSecondsAgo * 1000),
        heldSince: new Date(Date.now() - rejectedSecondsAgo * 1000),
        busyUntil: ended,
        releaseAt: ended,
        queuedUntil: ended,
      },
      result: null,
    }));
  }

  it("clears once the last held run resumes, and stays while some remain", async () => {
    await assign({ transcription: providerId });
    await busyFor("transcription", 30);
    const first = await heldRun("transcription_busy");
    const second = await heldRun("transcription_busy");
    expect(await holding()).toEqual({ transcription: true });
    expect(await countOpenSessionProblems()).toBe(1);

    await clearProcessingRunWait(first.runId);
    expect(await holding()).toEqual({ transcription: true });
    expect(await countOpenSessionProblems()).toBe(1);

    await clearProcessingRunWait(second.runId);
    expect(await holding()).toEqual({ transcription: false });
    expect(await countOpenSessionProblems()).toBe(0);
    // The row itself stays for the worker's rules: only an answer, or going
    // stale, ends the busy period, so a 429 meanwhile still counts.
    expect(await getAiBusy(providerId, "transcription")).toMatchObject({ strikes: 2 });
  });

  it("holds while a pending world update waits on it, until it leaves the hold", async () => {
    await assign({ recaps: providerId });
    await busyFor("recaps", 30);
    const run = await heldRun("recaps_busy");
    await waitWorldUpdate(run.campaignId, run.sessionId, "recaps_busy", "429 Too Many Requests");
    await clearProcessingRunWait(run.runId);
    expect(await holding()).toEqual({ recaps: true });

    await recordWorldUpdateFailure(run.campaignId, run.sessionId, "gave up", 1);
    expect(await holding()).toEqual({ recaps: false });
    expect(await countOpenSessionProblems()).toBe(1); // the failed world update
  });

  it("holds nothing for a single strike or a stale row, whatever waits", async () => {
    await assign({ transcription: providerId, recaps: providerId });
    await heldRun("transcription_busy");
    await heldRun("recaps_busy");
    await updateAiBusy(providerId, "transcription", (current) => ({
      next: { ...strike(current, 0, "transcription"), lastRejectedAt: new Date() },
      result: null,
    }));
    // Last 429, hold and turn eleven minutes ago: past AI_BUSY_STALE_MS.
    await busyFor("recaps", 11 * 60, 12 * 60);
    expect(await holding()).toEqual({ transcription: false, recaps: false });
    expect(await countOpenSessionProblems()).toBe(0);
  });

  it("is not held by a slow hold, which is listed on its own", async () => {
    await assign({ recaps: providerId });
    await busyFor("recaps", 30);
    const run = await startRecording();
    // Held as the worker holds slow work: the busy reason, and a next job
    // carrying slowHolds.
    await waitProcessingRun(
      run.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, run.runId),
      "recaps_busy",
      "no answer in time",
      60,
      1,
    );
    expect(await holding()).toEqual({ recaps: false });
    // Only the slow provider is counted.
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("stays current while a held job's turn was given out recently", async () => {
    await assign({ recaps: providerId });
    await heldRun("recaps_busy");
    // Last 429 and hold long past, but a turn handed out a minute ago.
    await busyFor("recaps", 11 * 60, 12 * 60);
    await updateAiBusy(providerId, "recaps", (current) => ({
      next: { ...current!, queuedUntil: new Date(Date.now() - 60_000) },
      result: null,
    }));
    expect(await holding()).toEqual({ recaps: true });
  });

  it("is never null, even for held work whose job has no model any more", async () => {
    await busyFor("recaps", 30);
    const run = await startRecording();
    await waitProcessingRun(
      run.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, run.runId),
      "recaps_busy",
      "429",
      5,
    );
    expect((await listAiBusy()).map((row) => row.holding)).toEqual([false]);
  });

  it("holds while the request let through has yet to answer", async () => {
    await busyFor("recaps", 30);
    await updateAiBusy(providerId, "recaps", (current) => ({
      next: { ...current!, releaseAt: new Date(Date.now() + 90_000) },
      result: null,
    }));
    expect(await holding()).toEqual({ recaps: true });
  });

  it("holds while a held job's turn is still ahead, with no wait of its own", async () => {
    // Recap links keep no wait; their turns are all that shows them.
    await busyFor("recaps", -20);
    expect(await holding()).toEqual({ recaps: true });
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("is not held by work waiting for another job or another provider", async () => {
    const [other] = await db
      .insert(aiProviders)
      .values({ name: "cloud", kind: "openai", baseUrl: "https://api.example/v1" })
      .returning({ id: aiProviders.id });
    await assign({ transcription: other!.id, recaps: providerId });
    await busyFor("transcription", 30);
    await busyFor("recaps", 30);
    // Its transcription goes to the other provider now, and nothing waits
    // for recaps.
    await heldRun("transcription_busy");
    await heldRun("recaps_busy").then((run) => clearProcessingRunWait(run.runId));
    expect(await holding()).toEqual({ transcription: false, recaps: false });
    expect(await countOpenSessionProblems()).toBe(0);
  });
});
