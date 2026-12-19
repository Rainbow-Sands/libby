import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { updateAiBusy } from "./ai-busy.ts";
import { db } from "./client.ts";
import { waitProcessingRun } from "./processing-runs.ts";
import { listAiSettingsWaits } from "./queries.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import { aiModelAssignments, aiProviders } from "./schema.ts";
import { countOpenSessionProblems, listSessionProblems } from "./session-problems.ts";
import { recordClip, startRecording, transcribeClip } from "./testing/fixtures.ts";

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
    randomUUID(),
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
    await waitProcessingRun(busy.runId, randomUUID(), "recaps_busy", "429", 60);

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
});
