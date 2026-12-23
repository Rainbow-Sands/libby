import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { createRecordingSession } from "./recording.ts";
import { sessionArtifacts, sessions, worldUpdates } from "./schema.ts";
import type { RecapSections } from "./session-notes.ts";
import type { WorldUpdate } from "./world.ts";
import {
  getSessionWorldChanges,
  getWorldProgress,
  getWorldSummary,
  getWorldUpdateAfterRegeneration,
  getWorldUpdateRetry,
  listFailedWorldUpdates,
  nextWorldStep,
  recordWorldUpdate,
  recordWorldUpdateFailure,
  retryWorldUpdate,
  waitWorldUpdate,
  worldVersion,
} from "./world-store.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { createCampaign, jobs } from "./testing/fixtures.ts";

// A failed world update can go back into the chain, in order, while nothing
// later has been applied; the admin failures view lists every one that gave up.

const recap: RecapSections = {
  recap: "The party crossed the mirror.",
  leftOff: "In the Mirrorways.",
  openThreads: [],
  loot: [],
  epicMoments: [],
  newFaces: [],
  rulings: [],
};
const noRecap = { epicMoments: [], openThreads: [], newFaces: [] };

// Writes a session's update as the worker does, from the world as it stands.
async function record(sessionId: string, update: WorldUpdate) {
  const version = await worldVersion(db, campaignId);
  return recordWorldUpdate(campaignId, sessionId, update, noRecap, [], version);
}

function introduces(name: string): WorldUpdate {
  return {
    pages: [
      {
        page: null,
        name,
        kind: "npc",
        aliases: [],
        references: [],
        status: null,
        questStatus: null,
        newFacts: [{ text: `${name} appeared.`, at: null }],
        supersededFacts: [],
        holder: null,
        holderGone: false,
        nameRevealed: false,
        related: [],
        summary: "",
        openThreads: [],
        newFaces: [],
      },
    ],
    possibleDuplicates: [],
    nameCorrections: [],
    epicMoments: [],
  };
}

async function finishedSession(campaignId: string, id: string, startedAt: string) {
  await createRecordingSession({ id, campaignId, channelId: "channel-1", sessionDir: `/${id}` });
  await db
    .update(sessions)
    .set({
      status: "done",
      activeRunId: null,
      startedAt: sql`${startedAt}::timestamp`,
      recapSections: { version: 1, sections: recap, stats: { durationSeconds: 0, speakers: [] } },
    })
    .where(eq(sessions.id, id));
}

async function worldUpdate(sessionId: string) {
  const [row] = await db.select().from(worldUpdates).where(eq(worldUpdates.sessionId, sessionId));
  return row;
}

const names = (pages: { content: { name: string } }[]) => pages.map((page) => page.content.name);

let campaignId: string;

beforeEach(async () => {
  campaignId = await createCampaign();
  await finishedSession(campaignId, "s1", "2026-12-01 20:00:00.123456");
  await finishedSession(campaignId, "s2", "2026-12-08 20:00:00.654321");
  await finishedSession(campaignId, "s3", "2026-12-15 20:00:00");
  expect(await record("s1", introduces("Madam Eva"))).toBe("recorded");
});

async function failS2() {
  expect(await recordWorldUpdateFailure(campaignId, "s2", "model fell over", 1)).toEqual({
    status: "failed",
    attempts: 1,
  });
}

describe("recordWorldUpdateFailure", () => {
  it("counts nothing once the update is settled", async () => {
    expect(await recordWorldUpdateFailure(campaignId, "s1", "late redelivery", 13)).toBeNull();
  });

  it("keeps an update pending until its last attempt, counting them", async () => {
    for (let attempt = 1; attempt < 13; attempt++) {
      expect(await recordWorldUpdateFailure(campaignId, "s2", `try ${attempt}`, 13)).toEqual({
        status: "pending",
        attempts: attempt,
      });
    }
    expect(await recordWorldUpdateFailure(campaignId, "s2", "try 13", 13)).toEqual({
      status: "failed",
      attempts: 13,
    });
  });
});

describe("listFailedWorldUpdates", () => {
  it("lists a failed update with its campaign, error and whether it can be retried", async () => {
    await failS2();

    expect(await listFailedWorldUpdates()).toEqual([
      {
        sessionId: "s2",
        sessionTitle: null,
        sessionStartedAt: expect.any(Date),
        campaignId,
        campaignName: "The Mirrorways",
        error: "model fell over",
        attempts: 1,
        failedAt: expect.any(Date),
        retry: "available",
        kept: { hasRecap: true, hasTranscript: false },
      },
    ]);
    expect(await getWorldUpdateRetry("s2")).toBe("available");
  });

  it("says when later sessions have already built on the world", async () => {
    await failS2();
    expect(await record("s3", introduces("Ireena"))).toBe("recorded");

    expect(await listFailedWorldUpdates()).toMatchObject([
      { sessionId: "s2", retry: "later-sessions" },
    ]);
    expect(await getWorldUpdateRetry("s2")).toBe("later-sessions");
  });

  it("says so too while the session is regenerated", async () => {
    await failS2();
    expect(await record("s3", introduces("Ireena"))).toBe("recorded");
    await regenerateS2();

    expect(await listFailedWorldUpdates()).toMatchObject([
      { sessionId: "s2", retry: "later-sessions" },
    ]);
    expect(await retryWorldUpdate("s2")).toEqual({ kind: "later-sessions" });
    expect((await getWorldProgress(campaignId)).failed).toMatchObject([
      { sessionId: "s2", retry: "later-sessions" },
    ]);
  });

  it("says when the session itself is no longer done", async () => {
    await failS2();
    await db.update(sessions).set({ status: "failed" }).where(eq(sessions.id, "s2"));

    expect(await listFailedWorldUpdates()).toMatchObject([
      { sessionId: "s2", retry: "session-unfinished" },
    ]);
  });

  it("leaves out updates that are done, pending or held", async () => {
    await waitWorldUpdate(campaignId, "s2", "recaps_no_model", "No model.");

    expect(await listFailedWorldUpdates()).toEqual([]);
    expect(await getWorldUpdateRetry("s1")).toBeNull();
    expect(await getWorldUpdateRetry("s2")).toBeNull();
  });
});

describe("retryWorldUpdate", () => {
  it("puts a failed update back in the chain with fresh attempts", async () => {
    await failS2();
    expect(await nextWorldStep(campaignId)).toMatchObject({ sessionId: "s3" });

    expect(await retryWorldUpdate("s2")).toEqual({ kind: "queued", campaignId });

    expect(await worldUpdate("s2")).toMatchObject({ status: "pending", attempts: 0, error: null });
    expect(await nextWorldStep(campaignId)).toMatchObject({ sessionId: "s2" });
    expect(await listFailedWorldUpdates()).toEqual([]);
  });

  it("applies the retried session first, then the later one on top of it", async () => {
    await failS2();
    await retryWorldUpdate("s2");

    expect(await record("s2", introduces("Ireena"))).toBe("recorded");
    expect(await nextWorldStep(campaignId)).toMatchObject({ sessionId: "s3" });
    expect(await record("s3", introduces("Strahd"))).toBe("recorded");

    expect(names(await getWorldSummary(campaignId)).toSorted()).toEqual([
      "Ireena",
      "Madam Eva",
      "Strahd",
    ]);
  });

  it("wakes the campaign's world chain in the same transaction", async () => {
    await failS2();

    await retryWorldUpdate("s2");

    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toMatchObject([{ data: { campaignId } }]);
  });

  it("still retries when later sessions only failed or were skipped", async () => {
    await failS2();
    await recordWorldUpdateFailure(campaignId, "s3", "model fell over again", 1);

    expect(await getWorldUpdateRetry("s2")).toBe("available");
    expect(await retryWorldUpdate("s2")).toEqual({ kind: "queued", campaignId });
    expect(await nextWorldStep(campaignId)).toMatchObject({ sessionId: "s2" });
  });

  it("refuses once a later session has been applied, and changes nothing", async () => {
    await failS2();
    await record("s3", introduces("Ireena"));

    expect(await retryWorldUpdate("s2")).toEqual({ kind: "later-sessions" });
    expect(await worldUpdate("s2")).toMatchObject({ status: "failed", error: "model fell over" });
    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toEqual([]);
  });

  it("refuses while the session is not done", async () => {
    await failS2();
    await db.update(sessions).set({ status: "summarizing" }).where(eq(sessions.id, "s2"));

    expect(await retryWorldUpdate("s2")).toEqual({ kind: "session-unfinished" });
    expect(await worldUpdate("s2")).toMatchObject({ status: "failed" });
  });

  it("refuses while a run regenerates the session, which stays done meanwhile", async () => {
    await failS2();
    await db.update(sessions).set({ activeRunId: randomUUID() }).where(eq(sessions.id, "s2"));

    expect(await getWorldUpdateRetry("s2")).toBe("session-unfinished");
    expect(await retryWorldUpdate("s2")).toEqual({ kind: "session-unfinished" });
    expect(await worldUpdate("s2")).toMatchObject({ status: "failed" });
  });

  it("reports an already pending update as queued, so a retry can be sent again", async () => {
    await failS2();
    await retryWorldUpdate("s2");

    expect(await retryWorldUpdate("s2")).toEqual({ kind: "queued", campaignId });
  });

  it("has nothing to retry for a done update or a session never tried", async () => {
    expect(await retryWorldUpdate("s1")).toEqual({ kind: "not-failed" });
    expect(await retryWorldUpdate("s3")).toEqual({ kind: "not-failed" });
  });
});

async function regenerateS2() {
  await db.update(sessions).set({ activeRunId: randomUUID() }).where(eq(sessions.id, "s2"));
}

describe("getSessionWorldChanges", () => {
  it("says a failed update is too late once a later session is in, also while it is regenerated", async () => {
    await failS2();
    expect(await getSessionWorldChanges("s2")).toMatchObject({ status: "failed", tooLate: false });
    expect(await record("s3", introduces("Ireena"))).toBe("recorded");
    expect(await getSessionWorldChanges("s2")).toMatchObject({ status: "failed", tooLate: true });
    await regenerateS2();
    expect(await getSessionWorldChanges("s2")).toMatchObject({ tooLate: true });
    // The ones the world has are never too late.
    expect(await getSessionWorldChanges("s1")).toMatchObject({ status: "done", tooLate: false });
  });
});

describe("getWorldUpdateAfterRegeneration", () => {
  it("says a regeneration will put the update back while nothing later is applied", async () => {
    await failS2();
    await recordWorldUpdateFailure(campaignId, "s3", "model fell over again", 1);
    await regenerateS2();

    expect(await getWorldUpdateRetry("s2")).toBe("session-unfinished");
    expect(await getWorldUpdateAfterRegeneration("s2")).toBe("available");
  });

  it("says the world has moved on once a later session has been applied", async () => {
    await failS2();
    await recordWorldUpdate(
      campaignId,
      "s3",
      introduces("Ireena"),
      noRecap,
      [],
      await worldVersion(db, campaignId),
    );
    await regenerateS2();

    expect(await getWorldUpdateAfterRegeneration("s2")).toBe("later-sessions");
  });

  it("promises nothing while a later session's update may be applied first", async () => {
    await failS2();
    await waitWorldUpdate(campaignId, "s3", "recaps_no_model", "No model.");
    await regenerateS2();

    expect(await getWorldUpdateAfterRegeneration("s2")).toBe("later-pending");
  });

  it("is null when the update has not failed", async () => {
    await regenerateS2();

    expect(await getWorldUpdateAfterRegeneration("s1")).toBeNull();
    expect(await getWorldUpdateAfterRegeneration("s2")).toBeNull();
  });
});

describe("recordWorldUpdate after a retry", () => {
  it("holds back a later session written while the retried one was waiting", async () => {
    await failS2();
    // s3's update was being written by the chain when the admin retried s2.
    await retryWorldUpdate("s2");

    expect(await record("s3", introduces("Strahd"))).toBe("earlier");

    expect(await worldUpdate("s3")).toMatchObject({ status: "pending" });
    expect(names(await getWorldSummary(campaignId))).toEqual(["Madam Eva"]);
    expect(await nextWorldStep(campaignId)).toMatchObject({ sessionId: "s2" });
  });

  it("is not held back by an earlier update the chain has passed over", async () => {
    // s2 was waiting when its session was taken back for regeneration, so the
    // chain moved past it.
    await waitWorldUpdate(campaignId, "s2", "recaps_no_model", "No model.");
    await db.update(sessions).set({ status: "summarizing" }).where(eq(sessions.id, "s2"));
    expect(await record("s3", introduces("Strahd"))).toBe("recorded");
    await db.update(sessions).set({ status: "done" }).where(eq(sessions.id, "s2"));

    await finishedSession(campaignId, "s4", "2026-12-22 20:00:00");
    expect(await record("s4", introduces("Ireena"))).toBe("recorded");
  });
});

describe("getWorldProgress", () => {
  it("names the next session the world writes, oldest first", async () => {
    expect(await getWorldProgress(campaignId)).toEqual({
      writing: {
        sessionId: "s2",
        waitingFor: null,
        stalled: false,
        blockedBy: null,
        stopped: null,
        kept: { hasRecap: true, hasTranscript: false },
      },
      failed: [],
      unfinishedSessionId: null,
      unfinishedWaitsForBilling: false,
      billingHold: null,
    });
  });

  it("says why the next session is held", async () => {
    await waitWorldUpdate(campaignId, "s2", "recaps_no_model", "No model.");

    expect((await getWorldProgress(campaignId)).writing).toEqual({
      sessionId: "s2",
      waitingFor: "recaps_no_model",
      stalled: false,
      blockedBy: null,
      stopped: null,
      kept: { hasRecap: true, hasTranscript: false },
    });
  });

  it("lists a failed update and moves on to the session after it", async () => {
    await failS2();

    expect(await getWorldProgress(campaignId)).toEqual({
      writing: {
        sessionId: "s3",
        waitingFor: null,
        stalled: false,
        blockedBy: null,
        stopped: null,
        kept: { hasRecap: true, hasTranscript: false },
      },
      failed: [
        { sessionId: "s2", retry: "available", kept: { hasRecap: true, hasTranscript: false } },
      ],
      unfinishedSessionId: null,
      unfinishedWaitsForBilling: false,
      billingHold: null,
    });
  });

  it("names the oldest session still being recorded or recapped", async () => {
    expect(await record("s2", introduces("Ireena"))).toBe("recorded");
    expect(await record("s3", introduces("Strahd"))).toBe("recorded");
    await createRecordingSession({
      id: "s4",
      campaignId,
      channelId: "channel-1",
      sessionDir: "/s4",
    });

    expect(await getWorldProgress(campaignId)).toEqual({
      writing: null,
      failed: [],
      unfinishedSessionId: "s4",
      unfinishedWaitsForBilling: false,
      billingHold: null,
    });
  });

  it("waits, as nextWorldStep does, while any session of the campaign has a run in progress", async () => {
    await createRecordingSession({
      id: "s4",
      campaignId,
      channelId: "channel-1",
      sessionDir: "/s4",
    });

    expect(await nextWorldStep(campaignId)).toEqual({ kind: "waiting", sessionId: "s4" });
    expect(await getWorldProgress(campaignId)).toEqual({
      writing: {
        sessionId: "s2",
        waitingFor: null,
        stalled: false,
        blockedBy: { sessionId: "s4", reason: "active-run", waitsForBilling: false },
        stopped: null,
        kept: { hasRecap: true, hasTranscript: false },
      },
      failed: [],
      unfinishedSessionId: "s4",
      unfinishedWaitsForBilling: false,
      billingHold: null,
    });
  });

  it("stops, as nextWorldStep does, at a session that needs a recap backfill", async () => {
    // s2 predates ledgers: a transcript and no recap.
    await db.update(sessions).set({ recapSections: null }).where(eq(sessions.id, "s2"));
    await db.insert(sessionArtifacts).values({
      sessionId: "s2",
      kind: "transcript",
      bucket: "artifacts",
      objectKey: "s2/transcript.json",
      contentType: "application/json",
      byteSize: 2,
      sha256: "0".repeat(64),
      isCurrent: true,
    });

    expect(await nextWorldStep(campaignId)).toEqual({ kind: "needs-recap", sessionId: "s2" });
    expect((await getWorldProgress(campaignId)).writing).toEqual({
      sessionId: "s2",
      waitingFor: null,
      stalled: false,
      blockedBy: { sessionId: "s2", reason: "needs-recap", waitsForBilling: false },
      stopped: null,
      kept: { hasRecap: false, hasTranscript: true },
    });
  });
});
