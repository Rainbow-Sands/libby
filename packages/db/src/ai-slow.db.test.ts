import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { updateAiBusy } from "./ai-busy.ts";
import { slowProvidersSql } from "./ai-slow.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { db } from "./client.ts";
import { waitProcessingRun } from "./processing-runs.ts";
import { listAiSettingsWaits } from "./queries.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import { aiModelAssignments, aiProviders } from "./schema.ts";
import { countOpenSessionProblems, listSessionProblems } from "./session-problems.ts";
import { recordClip, startRecording, transcribeClip, takeRunJob } from "./testing/fixtures.ts";

async function provider(name: string): Promise<string> {
  const [row] = await db
    .insert(aiProviders)
    .values({ name, kind: "openai-compatible", baseUrl: `http://${name}.local/v1` })
    .returning({ id: aiProviders.id });
  return row!.id;
}

async function assign(providerId: string, campaignId: string | null = null) {
  await db
    .insert(aiModelAssignments)
    .values({ campaignId, job: "recaps", providerId, model: "qwen" });
}

// A closed session whose run is writing its recap, ready to be held.
async function recappingSession() {
  const recording = await startRecording();
  await recordClip(recording, "clip-1");
  await transcribeClip(recording.sessionId, "clip-1");
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
  return recording;
}

// Held for a slow provider as the worker holds it: the busy reason, and a
// next job carrying slowHolds.
async function holdSlow(runId: string) {
  await waitProcessingRun(
    runId,
    await takeRunJob(JOB_QUEUES.advanceProcessingRun, runId),
    "recaps_busy",
    "Local llama / qwen was slow to answer: no answer within 30 minutes",
    60,
    1,
  );
}

describe("slow holds", () => {
  it("tells a slow hold from a busy one, with when it is sent again", async () => {
    const slow = await recappingSession();
    const busy = await recappingSession();
    await holdSlow(slow.runId);
    // A 429 hold's next job carries no slowHolds.
    await waitProcessingRun(
      busy.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, busy.runId),
      "recaps_busy",
      "429",
      60,
    );

    const waits = await listAiSettingsWaits();
    const bySession = new Map(waits.map((wait) => [wait.sessionId, wait]));
    expect(bySession.get(busy.sessionId)).toMatchObject({ cause: "busy" });
    expect(bySession.get(busy.sessionId)).not.toHaveProperty("resendAt");
    const held = bySession.get(slow.sessionId)!;
    expect(held.cause).toBe("slow");
    const resendIn = held.resendAt!.getTime() - Date.now();
    expect(resendIn).toBeGreaterThan(30_000);
    expect(resendIn).toBeLessThanOrEqual(61_000);
  });

  it("is never stuck, and counts once per provider and job in the badge", async () => {
    const gpu = await provider("gpu");
    await assign(gpu);
    const first = await recappingSession();
    const second = await recappingSession();
    await holdSlow(first.runId);
    await holdSlow(second.runId);

    expect(await listSessionProblems()).toEqual([]);
    // Two sessions held by one slow provider: one entry.
    expect(await countOpenSessionProblems()).toBe(1);

    // A campaign whose recaps go to another provider: a second one.
    const cloud = await provider("cloud");
    const third = await recappingSession();
    await assign(cloud, third.campaignId);
    await holdSlow(third.runId);
    expect(await countOpenSessionProblems()).toBe(2);
  });

  it("is counted apart from a busy provider, and not under it", async () => {
    const gpu = await provider("gpu");
    await assign(gpu);
    const slow = await recappingSession();
    await holdSlow(slow.runId);
    const now = new Date();
    await updateAiBusy(gpu, "recaps", () => ({
      next: {
        providerId: gpu,
        job: "recaps",
        baseUrl: "http://gpu.local/v1",
        error: "429 Too Many Requests",
        strikes: 2,
        holds: 1,
        lastRejectedAt: now,
        heldSince: now,
        busyUntil: new Date(now.getTime() + 15_000),
        releaseAt: null,
        queuedUntil: null,
      },
      result: null,
    }));

    // The busy provider and the slow hold, once each.
    expect(await countOpenSessionProblems()).toBe(2);
  });
  it("leaves out a retry that still carries slowHolds: it is spending attempts", async () => {
    const gpu = await provider("gpu");
    await assign(gpu);
    const retried = await recappingSession();
    await holdSlow(retried.runId);
    // pg-boss retries reuse the payload: after an ordinary failure, or a
    // slow answer past the resend limit, the same job runs again.
    await db.execute(sql`
      update pgboss.job set state = 'active', retry_count = 1, started_on = now()
      where name = 'advance-processing-run' and data->>'runId' = ${retried.runId}
    `);

    const [wait] = await listAiSettingsWaits();
    expect(wait).toMatchObject({ sessionId: retried.sessionId, cause: "busy" });
    expect(await countOpenSessionProblems()).toBe(0);
  });

  it("reads no queue while nothing waits under a busy reason", async () => {
    const recording = await recappingSession();
    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_no_model",
      "No model",
      60,
    );
    const plan = await db.execute<{ "QUERY PLAN": string }>(
      sql`explain (analyze, costs off, timing off, summary off) ${slowProvidersSql()}`,
    );
    const lines = plan.map((row) => row["QUERY PLAN"]);
    // Each branch's EXISTS gate is false, so its scan of pgboss.job never runs.
    const scans = lines.filter((line) => /Scan(?: using \S+)? on job(_common)?\b/.test(line));
    // One scan per branch: the run stages' and the world update's.
    expect(scans).toHaveLength(2);
    expect(scans.filter((line) => !line.includes("never executed"))).toEqual([]);
  });
});
