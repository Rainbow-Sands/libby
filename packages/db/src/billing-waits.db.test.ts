import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySubscriptionSnapshot, getDmAccount, setBillingCustomer } from "./billing.ts";
import {
  claimInference,
  parkCampaignWork,
  parkRun,
  parkSegment,
  releaseBillingWaits,
  releaseRun,
  wouldWaitForBilling,
  getStoppedSessionWait,
} from "./billing-waits.ts";
import { db } from "./client.ts";
import { grantDmCredit, revokeDmCredit, setDmFreeAccess } from "./dm-access.ts";
import type { ProcessingRunStatus } from "./domain.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  failProcessingRun,
  reconcilePendingJobs,
  startInferenceRegeneration,
} from "./processing-runs.ts";
import { getSessionDetail } from "./queries.ts";
import { deleteSession, getSessionDeletionPlan } from "./session-deletion.ts";
import {
  beginClosingSession,
  finishClosingSession,
  markSegmentAudioFailed,
  markSegmentReady,
  registerRecordingSegment,
} from "./recording.ts";
import {
  campaignBillingWaits,
  campaignMembers,
  processingRuns,
  sessionArtifacts,
  sessionSegments,
  sessions,
  users,
  worldRecapLinkRuns,
  worldUpdates,
} from "./schema.ts";
import {
  countOpenSessionProblems,
  getWorldProgress,
  listAiSettingsWaits,
  listSessionProblems,
  listStuckWorldUpdates,
  nextRecapLinkStep,
  nextWorldStep,
} from "./index.ts";
import {
  artifactWrite,
  clipRef,
  jobs,
  recordClip,
  run,
  segment,
  session,
  startRecording,
  transcribeClip,
  type RecordingFixture,
} from "./testing/fixtures.ts";
import { failSpeakerDetection, startSpeakerDetectionAgain } from "./speakers.ts";
import { uploadRoom } from "./testing/room-fixtures.ts";
import { startTranscriptRegeneration } from "./transcription.ts";
import { campaign as worldCampaign, unstartedSession } from "./testing/world-fixtures.ts";

// AI work waiting for a DM's billing, against a real Postgres
// (`pnpm test:db`): what parks, what starts it again, in which order, and
// that it is never lost, charged twice or called stuck.

const DM = "100000000000000001";
const ADMIN = "100000000000000003";
const DAY = 86_400_000;

beforeEach(async () => {
  process.env.PADDLE_PRICE_ID = "pri_test";
  delete process.env.DM_TRIAL_SESSIONS;
  await db.insert(users).values([
    { id: DM, username: "morgan" },
    { id: ADMIN, username: "ada", isAdmin: true },
  ]);
});

afterEach(() => {
  delete process.env.PADDLE_PRICE_ID;
  delete process.env.DM_TRIAL_SESSIONS;
});

async function subscribe(status: "active" | "canceled" = "active") {
  await setBillingCustomer(DM, "cus_1");
  await applySubscriptionSnapshot("cus_1", {
    subscriptionId: "sub_1",
    status,
    renewsAt: new Date(Date.now() + 30 * DAY),
    cancelsAtPeriodEnd: false,
    fetchedAt: new Date(),
  });
}

async function recording(campaignId?: string, daysAgo = 0): Promise<RecordingFixture> {
  const made = await startRecording();
  if (campaignId) {
    await db.update(sessions).set({ campaignId }).where(eq(sessions.id, made.sessionId));
  } else {
    await db
      .insert(campaignMembers)
      .values({ campaignId: made.campaignId, userId: DM, role: "dm" });
  }
  await db
    .update(sessions)
    .set({ startedAt: new Date(Date.now() - daysAgo * DAY) })
    .where(eq(sessions.id, made.sessionId));
  return { ...made, campaignId: campaignId ?? made.campaignId };
}

// What the worker does with a clip's job: asks, and parks it when told no.
async function workClip(made: RecordingFixture, segmentId: string): Promise<boolean> {
  if (await claimInference(made.sessionId)) return true;
  const clip = await segment(made.sessionId, segmentId);
  await parkSegment(clip!.transcriptionJobId!, made.runId, made.sessionId, segmentId);
  return false;
}

// A session past recording, parked at a step.
async function parkedAt(
  status: ProcessingRunStatus,
  campaignId?: string,
  daysAgo = 0,
): Promise<RecordingFixture> {
  const made = await recording(campaignId, daysAgo);
  await db.update(processingRuns).set({ status }).where(eq(processingRuns.id, made.runId));
  await db
    .update(sessions)
    .set({ status: status === "recapping" ? "summarizing" : (status as "transcribing") })
    .where(eq(sessions.id, made.sessionId));
  await parkRun(made.runId, status);
  return made;
}

const waiting = async (runId: string) => (await run(runId)).billingWaitingSince !== null;
const advanceJobs = async (runId: string) =>
  (await jobs(JOB_QUEUES.advanceProcessingRun)).filter((job) => job.data.runId === runId);
const age = (runIds: string[], hours: number) =>
  db
    .update(processingRuns)
    .set({ updatedAt: sql`(now() at time zone 'UTC') - make_interval(hours => ${hours})` })
    .where(inArray(processingRuns.id, runIds));
const finish = async (made: RecordingFixture, hoursAgo = 3) => {
  const at = new Date(Date.now() - hoursAgo * 3_600_000);
  await db
    .update(processingRuns)
    .set({ status: "done", updatedAt: at, finishedAt: at })
    .where(eq(processingRuns.id, made.runId));
  await db
    .update(sessions)
    .set({ status: "done", activeRunId: null })
    .where(eq(sessions.id, made.sessionId));
};

// Runs a session's transcription again, as a site admin does.
async function retranscribe(sessionId: string): Promise<string> {
  return startTranscriptRegeneration(sessionId, [clipRef("clip-1")]);
}

// Stops the recording and fails its run for good, as the worker does.
async function fail(made: RecordingFixture): Promise<void> {
  await beginClosingSession(made.sessionId, made.runId);
  await finishClosingSession(made.sessionId, made.runId);
  await failProcessingRun(made.runId, "boom");
  expect((await session(made.sessionId)).status).toBe("failed");
}

async function failedOnTrial(campaignId?: string): Promise<RecordingFixture> {
  const made = await recording(campaignId);
  await recordClip(made, "clip-1");
  expect(await claimInference(made.sessionId)).toBe(true);
  await fail(made);
  return made;
}

const trialUsed = async () => (await getDmAccount(DM))!.trial.used;

describe("a recording without active billing", () => {
  it.each(["never subscribed", "lapsed subscription", "spent credit", "used trial"])(
    "is saved whole and waits: %s",
    async (state) => {
      if (state === "lapsed subscription") await subscribe("canceled");
      if (state === "spent credit") {
        await grantDmCredit({ userId: DM, actorUserId: ADMIN, months: 1, source: "admin" });
        await revokeDmCredit(DM, ADMIN);
      }
      if (state === "used trial") {
        process.env.DM_TRIAL_SESSIONS = "1";
        expect(await claimInference((await recording()).sessionId)).toBe(true);
      }
      const made = await recording();
      await recordClip(made, "a", 1);
      expect(await workClip(made, "a")).toBe(false);
      // Later clips are still taken while the session waits.
      await recordClip(made, "b", 2);
      expect(await workClip(made, "b")).toBe(false);
      await beginClosingSession(made.sessionId, made.runId);
      await finishClosingSession(made.sessionId, made.runId);

      for (const id of ["a", "b"]) {
        expect(await segment(made.sessionId, id)).toMatchObject({
          audioStatus: "ready",
          transcriptionStatus: "pending",
          transcriptionJobId: null,
        });
      }
      expect(await run(made.runId)).toMatchObject({ status: "transcribing", error: null });
      expect(await waiting(made.runId)).toBe(true);
      expect((await session(made.sessionId)).billingBasis).toBeNull();
      expect((await getSessionDetail(made.sessionId))?.waitingFor).toBe("billing");
    },
  );

  it.each(["subscription", "credit", "free access"])(
    "is processed by itself once there is a %s",
    async (kind) => {
      const made = await recording();
      await recordClip(made, "a", 1);
      await workClip(made, "a");
      await beginClosingSession(made.sessionId, made.runId);
      await finishClosingSession(made.sessionId, made.runId);
      const old = await jobs(JOB_QUEUES.transcribeSegment);

      if (kind === "subscription") await subscribe();
      if (kind === "credit") {
        await grantDmCredit({ userId: DM, actorUserId: ADMIN, months: 1, source: "admin" });
      }
      if (kind === "free access") await setDmFreeAccess(DM, ADMIN, true);

      expect(await waiting(made.runId)).toBe(false);
      const clip = await segment(made.sessionId, "a");
      expect(clip!.transcriptionJobId).not.toBeNull();
      const queued = (await jobs(JOB_QUEUES.transcribeSegment)).filter(
        (job) => !old.some(({ id }) => id === job.id),
      );
      expect(queued.map((job) => job.id)).toEqual([clip!.transcriptionJobId]);
      expect((await session(made.sessionId)).billingBasis).toBe("access");
    },
  );

  it("is left waiting by a release while billing is still inactive", async () => {
    const made = await parkedAt("summarizing");
    expect(await releaseBillingWaits()).toBe(0);
    expect(await waiting(made.runId)).toBe(true);
  });

  it("runs once billing is turned off, or with nobody as DM", async () => {
    const made = await parkedAt("summarizing");
    delete process.env.PADDLE_PRICE_ID;
    expect(await claimInference(made.sessionId)).toBe(true);
    process.env.PADDLE_PRICE_ID = "pri_test";
    expect(await claimInference(made.sessionId)).toBe(false);
    await db.delete(campaignMembers).where(eq(campaignMembers.campaignId, made.campaignId));
    expect(await claimInference(made.sessionId)).toBe(true);
  });
});

describe("a lapse midway", () => {
  it("holds the next step and resumes there", async () => {
    await subscribe();
    const made = await recording();
    expect(await claimInference(made.sessionId)).toBe(true);
    await db
      .update(processingRuns)
      .set({ status: "recapping" })
      .where(eq(processingRuns.id, made.runId));
    await subscribe("canceled");
    expect(await claimInference(made.sessionId)).toBe(false);
    await parkRun(made.runId, "recapping");
    await subscribe();
    expect(await run(made.runId)).toMatchObject({ status: "recapping", billingWaitingSince: null });
    expect(await advanceJobs(made.runId)).toHaveLength(1);
  });

  it("while recording keeps the clips and starts them when billing is back", async () => {
    await subscribe();
    const made = await recording();
    await recordClip(made, "a", 1);
    expect(await workClip(made, "a")).toBe(true);
    await subscribe("canceled");
    await recordClip(made, "b", 2);
    expect(await workClip(made, "b")).toBe(false);
    expect(await run(made.runId)).toMatchObject({ status: "recording" });
    await subscribe();
    expect((await segment(made.sessionId, "b"))!.transcriptionJobId).not.toBeNull();
    expect(await waiting(made.runId)).toBe(false);
  });

  it("never stops a session on a trial slot", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    const made = await recording();
    expect(await claimInference(made.sessionId)).toBe(true);
    expect(await claimInference(made.sessionId)).toBe(true);
    expect((await getDmAccount(DM))?.trial).toMatchObject({ used: 1 });
  });

  it("starts the give-up clock of a later outage afresh", async () => {
    const made = await recording();
    await db
      .update(processingRuns)
      .set({
        status: "summarizing",
        waitingFor: "recaps_unreachable",
        waitingSince: new Date(Date.now() - 6 * DAY),
        waitingReasonSince: new Date(Date.now() - 6 * DAY),
      } as never)
      .where(eq(processingRuns.id, made.runId));
    await parkRun(made.runId, "summarizing");
    expect(await run(made.runId)).toMatchObject({ waitingFor: null, waitingSince: null });
    await subscribe();
    expect(await run(made.runId)).toMatchObject({ waitingFor: null, waitingSince: null });
  });
});

describe("races", () => {
  it("gives the last trial slot to one of many sessions", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    const made = [];
    for (let i = 0; i < 6; i++) made.push(await recording());
    const claims = await Promise.all(made.map((one) => claimInference(one.sessionId)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await getDmAccount(DM))?.trial).toMatchObject({ used: 1 });
  });

  it("starts a run once, however many releases run together", async () => {
    const made = await parkedAt("summarizing");
    await db.update(users).set({ dmFreeAccessSince: new Date() }).where(eq(users.id, DM));
    const results = await Promise.all([
      ...Array.from({ length: 5 }, () => releaseBillingWaits()),
      ...Array.from({ length: 5 }, () => releaseBillingWaits({ dmUserId: DM })),
      releaseRun(made.runId),
    ]);
    expect(results.filter((result) => result === true || result === 1)).toHaveLength(1);
    expect(await advanceJobs(made.runId)).toHaveLength(1);
  });

  it("leaves no clip parked when billing starts while clips are parking", async () => {
    const made = await recording();
    const ids = Array.from({ length: 12 }, (_, i) => `clip-${i}`);
    for (const [i, id] of ids.entries()) await recordClip(made, id, i);
    await Promise.all([...ids.map((id) => workClip(made, id)), subscribe()]);
    // Whatever parked after the activation's own release is the sweep's.
    await releaseBillingWaits();
    const parked = await db
      .select({ id: sessionSegments.segmentId })
      .from(sessionSegments)
      .where(
        sql`${sessionSegments.sessionId} = ${made.sessionId} and ${sessionSegments.transcriptionJobId} is null`,
      );
    expect(parked).toEqual([]);
    expect(await waiting(made.runId)).toBe(false);
  });
});

describe("the order", () => {
  it("is oldest first, one at a time in a campaign, across campaigns at once", async () => {
    const newest = await parkedAt("summarizing", undefined, 1);
    const oldest = await parkedAt("summarizing", newest.campaignId, 9);
    const middle = await parkedAt("summarizing", newest.campaignId, 5);
    const other = await parkedAt("summarizing", undefined, 3);
    await subscribe();
    expect(await waiting(oldest.runId)).toBe(false);
    expect(await waiting(other.runId)).toBe(false);
    expect(await waiting(middle.runId)).toBe(true);
    expect((await getSessionDetail(middle.sessionId))?.waitingFor).toBe("billing_queued");
    // Not its turn, asked directly either.
    expect(await claimInference(newest.sessionId, { inTurn: true })).toBe(false);

    // The world gets a moment to take the one just finished.
    await finish(oldest, 0);
    await releaseBillingWaits();
    expect(await waiting(middle.runId)).toBe(true);
    await finish(oldest);
    await releaseBillingWaits();
    expect(await waiting(middle.runId)).toBe(false);
    expect(await waiting(newest.runId)).toBe(true);
    await finish(middle);
    await releaseBillingWaits();
    expect(await waiting(newest.runId)).toBe(false);
  });

  it("spends the trial slots there are on the oldest and leaves the rest", async () => {
    const newer = await parkedAt("summarizing", undefined, 1);
    const older = await parkedAt("summarizing", newer.campaignId, 2);
    process.env.DM_TRIAL_SESSIONS = "1";
    await releaseBillingWaits();
    await finish(older);
    await releaseBillingWaits();
    expect((await session(older.sessionId)).billingBasis).toBe("trial");
    expect(await waiting(newer.runId)).toBe(true);
    expect((await getSessionDetail(newer.sessionId))?.waitingFor).toBe("billing");
  });
});

// What the failures page and its badge make of everything.
const listed = async () => ({
  problems: (await listSessionProblems()).length,
  waits: (await listAiSettingsWaits()).length,
  badge: await countOpenSessionProblems(),
});

describe("a waiting session", () => {
  it("is no problem however long it waits", async () => {
    const made = await parkedAt("summarizing");
    await age([made.runId], 24 * 200);
    expect(await listed()).toEqual({ problems: 0, waits: 0, badge: 0 });
    expect(await getSessionDetail(made.sessionId)).toMatchObject({
      stalled: false,
      waitingFor: "billing",
    });
  });

  it("is stuck when billing has been active for hours and nothing started it", async () => {
    const made = await parkedAt("summarizing");
    await age([made.runId], 24);
    const since = (hours: number) =>
      db
        .update(users)
        .set({ dmFreeAccessSince: new Date(Date.now() - hours * 3_600_000) })
        .where(eq(users.id, DM));
    await since(1);
    expect((await listed()).badge).toBe(0);
    await since(5);
    expect(await listed()).toMatchObject({ problems: 1, badge: 1 });
  });

  it("is left alone by the worker's startup", async () => {
    const made = await recording();
    await recordClip(made, "a", 1);
    await workClip(made, "a");
    await beginClosingSession(made.sessionId, made.runId);
    await finishClosingSession(made.sessionId, made.runId);
    const later = await parkedAt("recapping");
    const before = (await jobs(JOB_QUEUES.transcribeSegment)).length;
    await reconcilePendingJobs();
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(before);
    expect(await advanceJobs(later.runId)).toEqual([]);
    expect(await waiting(made.runId)).toBe(true);
    expect(await waiting(later.runId)).toBe(true);
  });
});

describe("a campaign's parked world chain", () => {
  it("wakes once with one job when billing starts", async () => {
    const made = await recording();
    await finish(made);
    await parkCampaignWork(made.campaignId, "world", made.sessionId);
    await parkCampaignWork(made.campaignId, "world", made.sessionId);
    expect(await releaseBillingWaits()).toBe(0);
    await db.update(users).set({ dmFreeAccessSince: new Date() }).where(eq(users.id, DM));
    const released = await Promise.all([releaseBillingWaits(), releaseBillingWaits()]);
    expect(released.reduce((a, b) => a + b)).toBe(1);
    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toHaveLength(1);
    expect(await db.select().from(campaignBillingWaits)).toEqual([]);
  });
});

const remains = async (made: RecordingFixture) =>
  (await db.select().from(sessions).where(eq(sessions.id, made.sessionId))).length;

const unrecapped = async (made: RecordingFixture) =>
  (await getSessionDeletionPlan(made.campaignId, made.sessionId)).unrecapped;

describe("a session Libby has finished", () => {
  async function finishedOn(basis: "access" | "trial"): Promise<RecordingFixture> {
    const made = await recording();
    if (basis === "access") await subscribe();
    else process.env.DM_TRIAL_SESSIONS = "1";
    expect(await claimInference(made.sessionId)).toBe(true);
    expect((await session(made.sessionId)).billingBasis).toBe(basis);
    await finish(made, 0);
    if (basis === "access") {
      await subscribe("canceled");
      process.env.DM_TRIAL_SESSIONS = "1";
    }
    return made;
  }

  it.each(["trial", "access"] as const)(
    "on %s gets its first world update and links, and no later run, without billing",
    async (basis) => {
      const { sessionId, campaignId } = await finishedOn(basis);
      expect(await claimInference(sessionId)).toBe(false);
      expect(await wouldWaitForBilling(sessionId)).toBe(true);
      expect((await getStoppedSessionWait(sessionId))?.waits).toBe(false);

      expect(await claimInference(sessionId, { work: "world" })).toBe(true);
      await db.insert(worldUpdates).values({ sessionId, campaignId, status: "done" });
      expect(await claimInference(sessionId, { work: "world" })).toBe(false);

      expect(await claimInference(sessionId, { work: "links" })).toBe(true);
      await db
        .insert(worldRecapLinkRuns)
        .values({ sessionId, campaignId, recapHash: "a", status: "done" });
      expect(await claimInference(sessionId, { work: "links" })).toBe(false);

      await subscribe();
      for (const work of ["run", "world", "links"] as const) {
        expect(await claimInference(sessionId, { work })).toBe(true);
      }
    },
  );

  it("may be regenerated while the trial has a slot free, using none", async () => {
    const { sessionId } = await finishedOn("trial");
    process.env.DM_TRIAL_SESSIONS = "2";
    expect(await claimInference(sessionId)).toBe(true);
    expect((await getDmAccount(DM))?.trial.used).toBe(1);
  });

  it("releases a parked first world update, and leaves a later one waiting", async () => {
    const { sessionId, campaignId } = await finishedOn("trial");
    await parkCampaignWork(campaignId, "world", sessionId);
    expect(await releaseBillingWaits()).toBe(1);
    await db.insert(worldUpdates).values({ sessionId, campaignId, status: "done" });
    await parkCampaignWork(campaignId, "world", sessionId);
    await parkCampaignWork(campaignId, "backfill", sessionId);
    expect(await releaseBillingWaits()).toBe(0);
  });

  it("takes a trial slot again when it is retried after failing, or waits", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    const first = await failedOnTrial();
    expect(await trialUsed()).toBe(0);
    const second = await recording(first.campaignId);
    expect(await claimInference(second.sessionId)).toBe(true);
    // Its slot went to another session, so a retry would wait, and does.
    expect(await wouldWaitForBilling(first.sessionId)).toBe(true);
    const retry = await retranscribe(first.sessionId);
    expect(await claimInference(first.sessionId)).toBe(false);
    expect(await trialUsed()).toBe(1);
    await parkRun(retry, "transcribing");
    expect(await releaseBillingWaits()).toBe(0);
    expect((await segment(first.sessionId, "clip-1"))!.audioStatus).toBe("ready");

    // A slot that is free again lets it go on, counted once.
    await fail(second);
    expect(await releaseBillingWaits()).toBe(1);
    expect(await claimInference(first.sessionId)).toBe(true);
    expect(await claimInference(first.sessionId)).toBe(true);
    expect(await trialUsed()).toBe(1);
  });

  it("takes a slot again, or waits, when its voices are looked for again", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    const room = await uploadRoom();
    const dm = { campaignId: room.campaignId, userId: DM, role: "dm" as const };
    await db.insert(campaignMembers).values(dm);
    expect(await claimInference(room.sessionId)).toBe(true);
    await failSpeakerDetection(room.sessionId, room.runId, "boom");
    expect(await trialUsed()).toBe(0);
    const other = await recording(room.campaignId);
    expect(await claimInference(other.sessionId)).toBe(true);

    const again = (await startSpeakerDetectionAgain(room.sessionId))!;
    expect(await claimInference(room.sessionId)).toBe(false);
    expect(await trialUsed()).toBe(1);
    await parkRun(again, "detecting");
    // What the page goes by to say when the transcript comes.
    expect(await getSessionDetail(room.sessionId)).toMatchObject({
      status: "detecting",
      waitingFor: "billing",
    });
    expect(await releaseBillingWaits()).toBe(0);
    await fail(other);
    expect(await releaseBillingWaits()).toBe(1);
    expect(await claimInference(room.sessionId)).toBe(true);
    expect(await trialUsed()).toBe(1);
  });

  it("waits as one still to be transcribed when it failed before it had lines", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    const first = await failedOnTrial();
    await claimInference((await recording(first.campaignId)).sessionId);
    const retry = await retranscribe(first.sessionId);
    expect(await claimInference(first.sessionId)).toBe(false);
    await parkRun(retry, "transcribing");
    expect(await getSessionDetail(first.sessionId)).toMatchObject({
      status: "transcribing",
      waitingFor: "billing",
      regeneration: null,
    });
  });

  it("gives the last slot to one of two failed sessions retried at once", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    const first = await failedOnTrial();
    const second = await failedOnTrial(first.campaignId);
    const ids = [first.sessionId, second.sessionId];
    await Promise.all(ids.map((id) => retranscribe(id)));
    const claims = await Promise.all(ids.map((id) => claimInference(id)));
    expect(claims.toSorted()).toEqual([false, true]);
    expect(await trialUsed()).toBe(1);
  });

  it("takes a slot when its access ended before the retry", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    await setDmFreeAccess(DM, ADMIN, true);
    const first = await failedOnTrial();
    await setDmFreeAccess(DM, ADMIN, false);
    const second = await recording(first.campaignId);
    expect(await claimInference(second.sessionId)).toBe(true);
    await retranscribe(first.sessionId);
    expect(await claimInference(first.sessionId)).toBe(false);
  });

  it("keeps the slot of a finished session whose regeneration fails", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    const made = await recording();
    await recordClip(made, "clip-1");
    expect(await claimInference(made.sessionId)).toBe(true);
    await finish(made, 0);
    await failProcessingRun(await retranscribe(made.sessionId), "boom");
    await retranscribe(made.sessionId);
    expect(await trialUsed()).toBe(1);
  });
});

describe("getStoppedSessionWait", () => {
  it("counts a session that failed for want of its clips, but no other failure", async () => {
    const { sessionId, runId } = await recording();
    await registerRecordingSegment(sessionId, runId, clipRef("late"));
    await markSegmentAudioFailed(sessionId, runId, "late", "S3 down");
    await beginClosingSession(sessionId, runId);
    await finishClosingSession(sessionId, runId);
    expect((await session(sessionId)).status).toBe("failed");
    expect((await getStoppedSessionWait(sessionId))?.waits).toBe(true);

    await db.update(processingRuns).set({ error: "The recap model is missing" });
    expect((await getStoppedSessionWait(sessionId))?.waits).toBe(false);
  });

  it("says whether any of a waiting session is transcribed", async () => {
    const made = await recording();
    await subscribe();
    await recordClip(made, "clip-1");
    expect(await claimInference(made.sessionId)).toBe(true);
    await subscribe("canceled");
    const { sessionId, campaignId } = made;
    expect(await getStoppedSessionWait(sessionId)).toEqual({
      campaignId,
      waits: true,
      transcribed: false,
    });
    await transcribeClip(sessionId, "clip-1");
    expect(await getStoppedSessionWait(sessionId)).toMatchObject({
      waits: true,
      transcribed: true,
    });
  });

  it("knows before the last clips are saved, with nothing parked yet", async () => {
    const { sessionId, runId } = await recording();
    await beginClosingSession(sessionId, runId);
    expect(await waiting(runId)).toBe(false);
    expect((await getStoppedSessionWait(sessionId))?.waits).toBe(true);
    process.env.DM_TRIAL_SESSIONS = "1";
    expect((await getStoppedSessionWait(sessionId))?.waits).toBe(false);
    // The session on the last slot goes ahead; the next one waits.
    expect(await claimInference(sessionId)).toBe(true);
    expect((await getStoppedSessionWait(sessionId))?.waits).toBe(false);
  });
});

const settle = (campaignId: string, sessionId: string, status: "done" | "skipped" | "failed") =>
  db.insert(worldUpdates).values({
    campaignId,
    sessionId,
    status,
    updatedAt: new Date(Date.now() - 3 * 3_600_000),
  });
async function parkRewrite(sessionId: string): Promise<string> {
  const runId = await startInferenceRegeneration(sessionId);
  expect(await claimInference(sessionId, { inTurn: true })).toBe(false);
  await parkRun(runId, "summarizing");
  return runId;
}

const ledgerOf = (sessionId: string) =>
  and(eq(sessionArtifacts.sessionId, sessionId), eq(sessionArtifacts.kind, "session_ledger"));

describe("a finished session's parked rewrite", () => {
  // A is finished on the trial, and with it, its rewrite waits for good; B is
  // finished on the trial's other slot.
  async function twoFinished(): Promise<{ campaignId: string; a: string; b: string }> {
    process.env.DM_TRIAL_SESSIONS = "2";
    const campaignId = await worldCampaign();
    await db.update(campaignMembers).set({ role: "player" }).where(eq(campaignMembers.role, "dm"));
    await db.insert(campaignMembers).values({ campaignId, userId: DM, role: "dm" });
    const ids: string[] = [];
    for (const daysAgo of [5, 4]) {
      const { sessionId } = await unstartedSession(campaignId, daysAgo);
      await db
        .update(sessions)
        .set({
          billingBasis: "trial",
          recapSections: { sections: { daysAgo }, stats: { speakers: [] } } as never,
        })
        .where(eq(sessions.id, sessionId));
      ids.push(sessionId);
    }
    return { campaignId, a: ids[0]!, b: ids[1]! };
  }
  it.each(["done", "skipped", "failed"] as const)(
    "doesn't hold up a later session's first world update, its own being %s",
    async (status) => {
      const { campaignId, a, b } = await twoFinished();
      await settle(campaignId, a, status);
      await parkRewrite(a);
      expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId: b });
      expect(await claimInference(b, { work: "world" })).toBe(true);
      expect((await getWorldProgress(campaignId)).writing).toMatchObject({
        sessionId: b,
        blockedBy: null,
      });
      // The failures page's rule: with its job lost, B's update is stuck.
      expect((await listStuckWorldUpdates()).map((row) => row.sessionId)).toEqual([b]);
    },
  );

  it("doesn't hold up the session's own first world update either", async () => {
    const { campaignId, a } = await twoFinished();
    await parkRewrite(a);
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId: a });
    expect((await getWorldProgress(campaignId)).writing).toMatchObject({ blockedBy: null });
  });

  it("holds the world while it is what gives the session a ledger", async () => {
    const { campaignId, a } = await twoFinished();
    await db.delete(sessionArtifacts).where(eq(sessionArtifacts.kind, "session_ledger"));
    await parkRewrite(a);
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "billing", sessionId: a });
    await parkCampaignWork(campaignId, "world", a);
    // Its world update may run, but not the rewrite it needs: no sweep wakes it.
    expect(await releaseBillingWaits()).toBe(0);
    expect((await getSessionDetail(a))?.waitingFor).toBe("billing");
    expect(await listStuckWorldUpdates()).toEqual([]);
  });

  it("is named as what the first pages wait for, until its turn comes", async () => {
    const { campaignId, a, b } = await twoFinished();
    await db.delete(sessionArtifacts).where(ledgerOf(a));
    await parkRewrite(a);
    // A's own rewrite holds it up, and B behind it.
    const progress = await getWorldProgress(campaignId);
    expect(progress.writing).toMatchObject({
      sessionId: a,
      blockedBy: { sessionId: a, reason: "active-run", waitsForBilling: true },
    });
    expect(progress.billingHold).toEqual({ sessionId: a, laterSessions: true });

    // Never finished, nor let through, it holds up B, the first session that is.
    await db
      .update(sessions)
      .set({ status: "summarizing", billingBasis: null })
      .where(eq(sessions.id, a));
    process.env.DM_TRIAL_SESSIONS = "1";
    const first = await getWorldProgress(campaignId);
    expect(first.writing).toMatchObject({
      sessionId: b,
      blockedBy: { sessionId: a, waitsForBilling: true },
    });
    expect(first).toMatchObject({
      unfinishedSessionId: a,
      unfinishedWaitsForBilling: true,
      billingHold: { sessionId: a, laterSessions: true },
    });

    process.env.DM_TRIAL_SESSIONS = "9";
    expect(await getWorldProgress(campaignId)).toMatchObject({
      writing: { blockedBy: { sessionId: a, waitsForBilling: false } },
      unfinishedWaitsForBilling: false,
      billingHold: null,
    });
  });

  it("is told apart from a recap backfill that waits, and a world update that does", async () => {
    const { campaignId, a, b } = await twoFinished();
    await db.update(sessions).set({ recapSections: null }).where(eq(sessions.id, a));
    await db.delete(sessionArtifacts).where(ledgerOf(a));
    expect((await getWorldProgress(campaignId)).writing?.blockedBy).toEqual({
      sessionId: a,
      reason: "needs-recap",
      waitsForBilling: false,
    });
    await parkCampaignWork(campaignId, "backfill", a);
    expect(await getWorldProgress(campaignId)).toMatchObject({
      writing: { blockedBy: { sessionId: a, reason: "needs-recap", waitsForBilling: true } },
      billingHold: { sessionId: a, laterSessions: true },
    });

    await settle(campaignId, a, "done");
    expect((await getWorldProgress(campaignId)).billingHold).toBeNull();
    process.env.DM_TRIAL_SESSIONS = "0";
    await db.update(sessions).set({ billingBasis: "access" }).where(eq(sessions.id, b));
    await parkCampaignWork(campaignId, "world", b);
    expect((await getWorldProgress(campaignId)).billingHold).toEqual({
      sessionId: b,
      laterSessions: false,
    });
    await subscribe();
    expect((await getWorldProgress(campaignId)).billingHold).toBeNull();
  });

  it("isn't named while the world has gone on without what it writes", async () => {
    const { campaignId, a, b } = await twoFinished();
    await settle(campaignId, a, "done");
    await settle(campaignId, b, "done");
    await parkRewrite(b);
    expect((await getWorldProgress(campaignId)).billingHold).toBeNull();
  });

  it("makes no session wait its turn that will never be added", async () => {
    const { campaignId, a, b } = await twoFinished();
    await db.delete(sessionArtifacts).where(ledgerOf(a));
    await parkRewrite(a);
    await db.update(sessions).set({ status: "failed" }).where(eq(sessions.id, b));
    // A failed session gives its trial slot back.
    process.env.DM_TRIAL_SESSIONS = "0";
    expect((await getWorldProgress(campaignId)).billingHold).toEqual({
      sessionId: a,
      laterSessions: false,
    });
  });

  it("promises no pages from an unfinished session the world has gone past", async () => {
    const { campaignId, a, b } = await twoFinished();
    await parkRewrite(a);
    await db
      .update(sessions)
      .set({ status: "summarizing", billingBasis: null })
      .where(eq(sessions.id, a));
    process.env.DM_TRIAL_SESSIONS = "1";
    expect((await getWorldProgress(campaignId)).unfinishedSessionId).toBe(a);
    await settle(campaignId, b, "done");
    expect(await getWorldProgress(campaignId)).toMatchObject({
      unfinishedSessionId: null,
      unfinishedWaitsForBilling: false,
      billingHold: null,
    });
  });

  it("holds nothing up once the world has gone past the session", async () => {
    const { campaignId, a, b } = await twoFinished();
    await db.delete(sessionArtifacts).where(eq(sessionArtifacts.sessionId, a));
    await db.update(sessions).set({ status: "summarizing" }).where(eq(sessions.id, a));
    await settle(campaignId, b, "done");
    const { sessionId: c } = await unstartedSession(campaignId, 3);
    const runId = randomUUID();
    await db.insert(processingRuns).values({
      id: runId,
      sessionId: a,
      kind: "retranscription",
      status: "summarizing",
      billingWaitingSince: new Date(),
    });
    await db.update(sessions).set({ activeRunId: runId }).where(eq(sessions.id, a));
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId: c });
  });

  it("hides no first links behind links that must wait, and those are linked later", async () => {
    const { campaignId, a, b } = await twoFinished();
    await settle(campaignId, a, "done");
    await settle(campaignId, b, "done");
    const linked = (sessionId: string, recapHash: string) =>
      db.insert(worldRecapLinkRuns).values({ campaignId, sessionId, recapHash, status: "done" });
    await linked(a, "of an older recap");
    const step = await nextRecapLinkStep(campaignId);
    expect(step).toMatchObject({ kind: "next", sessionId: b });
    expect(await claimInference(b, { work: "links" })).toBe(true);
    await linked(b, (step as { recapHash: string }).recapHash);

    expect(await nextRecapLinkStep(campaignId)).toEqual({ kind: "billing", sessionId: a });
    await parkCampaignWork(campaignId, "links", a);
    expect(await releaseBillingWaits()).toBe(0);
    await subscribe();
    expect(await db.select().from(campaignBillingWaits)).toEqual([]);
    expect(await nextRecapLinkStep(campaignId)).toMatchObject({ kind: "next", sessionId: a });
  });

  it("waits at first links before later ones, since billing lets those through first", async () => {
    const { campaignId, a, b } = await twoFinished();
    process.env.DM_TRIAL_SESSIONS = "1";
    await db.update(sessions).set({ billingBasis: "access" });
    await settle(campaignId, a, "done");
    await settle(campaignId, b, "done");
    await db
      .insert(worldRecapLinkRuns)
      .values({ campaignId, sessionId: a, recapHash: "old", status: "done" });
    expect(await nextRecapLinkStep(campaignId)).toEqual({ kind: "billing", sessionId: b });
    await parkCampaignWork(campaignId, "links", b);
    process.env.DM_TRIAL_SESSIONS = "2";
    expect(await releaseBillingWaits()).toBe(1);
    expect(await nextRecapLinkStep(campaignId)).toMatchObject({ kind: "next", sessionId: b });
  });
});

// A transaction that has taken `lock` and holds it until `release`.
async function holding(lock: SQL): Promise<{ release: () => Promise<void> }> {
  let locked!: () => void;
  const ready = new Promise<void>((resolve) => (locked = resolve));
  let letGo!: () => void;
  const go = new Promise<void>((resolve) => (letGo = resolve));
  const held = db.transaction(async (tx) => {
    await tx.execute(lock);
    locked();
    await go;
  });
  await ready;
  return {
    release: async () => {
      letGo();
      await held;
    },
  };
}

async function untilBlocked(count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const [row] = await db.execute<{ waiting: number }>(sql`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      expect(row!.waiting).toBe(count);
    },
    { timeout: 5000, interval: 10 },
  );
}

describe("deleting a session that waits for billing", () => {
  async function parkedWithClip(): Promise<RecordingFixture> {
    const made = await recording();
    await recordClip(made, "clip-1");
    await workClip(made, "clip-1");
    await beginClosingSession(made.sessionId, made.runId);
    await finishClosingSession(made.sessionId, made.runId);
    expect(await waiting(made.runId)).toBe(true);
    return made;
  }

  it("goes with its audio, and uses no trial session", async () => {
    const made = await parkedWithClip();
    process.env.DM_TRIAL_SESSIONS = "2";
    expect((await getSessionDeletionPlan(made.campaignId, made.sessionId)).refusal).toBeNull();
    const { objects } = await deleteSession(made.campaignId, made.sessionId, DM, []);
    expect(objects.map((object) => object.kind)).toEqual(["audio"]);
    expect(await remains(made)).toBe(0);
    expect((await getDmAccount(DM))?.trial.used).toBe(0);
    expect(await releaseBillingWaits()).toBe(0);
  });

  it("is refused while it records, and once Libby has started on it", async () => {
    const live = await recording();
    await parkRun(live.runId, "recording");
    await expect(deleteSession(live.campaignId, live.sessionId, DM, [])).rejects.toThrow("/stop");
    expect(await remains(live)).toBe(1);

    const started = await parkedAt("summarizing", live.campaignId, 1);
    await subscribe();
    expect(await waiting(started.runId)).toBe(false);
    await expect(deleteSession(started.campaignId, started.sessionId, DM, [])).rejects.toThrow(
      "still working",
    );
    expect(await remains(started)).toBe(1);
  });

  it("never waits for a transaction that holds the run, the session or a clip", async () => {
    const made = await parkedWithClip();
    for (const lock of [
      sql`select 1 from processing_runs where id = ${made.runId} for update`,
      sql`select 1 from sessions where id = ${made.sessionId} for key share`,
      sql`select 1 from session_segments where session_id = ${made.sessionId} for update`,
    ]) {
      await db.transaction(async (tx) => {
        await tx.execute(lock);
        await expect(deleteSession(made.campaignId, made.sessionId, DM, [])).rejects.toThrow(
          "busy with this session",
        );
      });
      expect(await remains(made)).toBe(1);
    }
  });

  it("tells the dialog whether any of it is transcribed", async () => {
    const made = await recording();
    await recordClip(made, "clip-1");
    await recordClip(made, "clip-2", 1);
    await workClip(made, "clip-2");
    await beginClosingSession(made.sessionId, made.runId);
    await finishClosingSession(made.sessionId, made.runId);
    expect(await unrecapped(made)).toEqual({ transcribed: false });
    await transcribeClip(made.sessionId, "clip-1");
    expect(await unrecapped(made)).toEqual({ transcribed: true });

    const artifact = artifactWrite("transcript");
    await db.insert(sessionArtifacts).values({
      ...artifact,
      sessionId: made.sessionId,
      kind: "transcript",
      isCurrent: true,
    });
    expect(await unrecapped(made)).toEqual({ transcribed: true });
    await db.update(sessions).set({ recap: "They met." }).where(eq(sessions.id, made.sessionId));
    expect(await unrecapped(made)).toBeNull();
  });

  it("is refused while the recording closes, or a clip is still being saved", async () => {
    const made = await recording();
    await recordClip(made, "clip-1");
    await workClip(made, "clip-1");
    await beginClosingSession(made.sessionId, made.runId);
    await expect(deleteSession(made.campaignId, made.sessionId, DM, [])).rejects.toThrow("/stop");
    await finishClosingSession(made.sessionId, made.runId);
    await db.update(sessionSegments).set({ audioStatus: "recording" });
    await expect(deleteSession(made.campaignId, made.sessionId, DM, [])).rejects.toThrow(
      "still working",
    );
    expect(await remains(made)).toBe(1);
  });

  // Whichever comes first, a delete only ever takes a session whose recording
  // had ended, and the end of the recording never fails.
  it("racing the end of the recording, never takes a session still recording", async () => {
    for (let round = 0; round < 10; round++) {
      const made = await recording();
      await recordClip(made, "clip-1");
      await workClip(made, "clip-1");
      const ended: string[] = [];
      const end = (async () => {
        await beginClosingSession(made.sessionId, made.runId);
        await finishClosingSession(made.sessionId, made.runId);
        ended.push("ended");
      })();
      const deletes = Array.from({ length: 4 }, async (_, index) => {
        await new Promise((resolve) => setTimeout(resolve, index * 2));
        return deleteSession(made.campaignId, made.sessionId, DM, []);
      });
      const results = await Promise.allSettled(deletes);
      await expect(end).resolves.toBeUndefined();
      for (const result of results) {
        if (result.status === "rejected") {
          expect(String(result.reason)).toMatch(/\/stop|busy with this session|can't find/);
        }
      }
      const gone = results.filter((result) => result.status === "fulfilled").length;
      expect(gone).toBeLessThanOrEqual(1);
      expect(await remains(made)).toBe(1 - gone);
    }
  });

  // The end of the recording holds the run and the session: a delete at that
  // moment gives up, and one that read the session before it is refused.
  it("at the moment the recording ends, gives up rather than wait", async () => {
    const made = await recording();
    await recordClip(made, "clip-1");
    await workClip(made, "clip-1");
    await beginClosingSession(made.sessionId, made.runId);
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${made.runId} for update`);
      await tx.execute(
        sql`update sessions set status = 'transcribing' where id = ${made.sessionId}`,
      );
      await expect(deleteSession(made.campaignId, made.sessionId, DM, [])).rejects.toThrow(
        "busy with this session",
      );
    });
    expect(await remains(made)).toBe(1);
  });

  it("racing a late clip, either refuses the clip or keeps the session with it", async () => {
    for (let round = 0; round < 10; round++) {
      const made = await parkedWithClip();
      await db
        .update(sessionSegments)
        .set({ audioStatus: "failed", transcriptionStatus: "failed" })
        .where(eq(sessionSegments.sessionId, made.sessionId));
      const [deleted, clip] = await Promise.allSettled([
        deleteSession(made.campaignId, made.sessionId, DM, []),
        markSegmentReady(made.sessionId, made.runId, "clip-1"),
      ]);
      expect(clip.status).toBe("fulfilled");
      const saved = clip.status === "fulfilled" ? clip.value : null;
      const gone = deleted.status === "fulfilled";
      if (!gone) expect(String(deleted.reason)).toContain("busy with this session");
      expect(await remains(made)).toBe(gone ? 0 : 1);
      if (saved === "refused") expect(gone).toBe(true);
      if (!gone) expect(saved).toBe("queued");
    }
  });

  // The delete holds the session and stops at its last statement, which lists
  // the audio to remove; the other side arrives, waits, and finds it gone.
  const deleting = async (made: RecordingFixture) => {
    const table = await holding(sql`lock table orphaned_objects in share mode`);
    const deleted = deleteSession(made.campaignId, made.sessionId, DM, []);
    await untilBlocked(1);
    return { deleted, release: table.release };
  };

  it("first, leaves a payment nothing to start and charges no trial slot", async () => {
    const made = await parkedWithClip();
    const before = (await jobs(JOB_QUEUES.transcribeSegment)).length;
    const { deleted, release } = await deleting(made);
    const paid = subscribe();
    await untilBlocked(2);
    await release();
    await deleted;
    await paid;
    expect(await remains(made)).toBe(0);
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(before);
  });

  it("second, is refused while a payment starts it", async () => {
    const made = await parkedWithClip();
    // The release holds the run and stops at its clip.
    const clip = await holding(
      sql`select 1 from session_segments where session_id = ${made.sessionId} for update`,
    );
    const paid = subscribe();
    await untilBlocked(1);
    await expect(deleteSession(made.campaignId, made.sessionId, DM, [])).rejects.toThrow(
      "busy with this session",
    );
    await clip.release();
    await paid;
    expect(await remains(made)).toBe(1);
    expect(await waiting(made.runId)).toBe(false);
  });

  it("first, has a late clip refused, so its upload is removed", async () => {
    const made = await parkedWithClip();
    await db
      .update(sessionSegments)
      .set({ audioStatus: "failed", transcriptionStatus: "failed" })
      .where(eq(sessionSegments.sessionId, made.sessionId));
    const { deleted, release } = await deleting(made);
    const clip = markSegmentReady(made.sessionId, made.runId, "clip-1");
    await untilBlocked(2);
    await release();
    await deleted;
    expect(await clip).toBe("refused");
    expect(await remains(made)).toBe(0);
  });

  it("second, is refused while a late clip is being saved", async () => {
    const made = await parkedWithClip();
    await db
      .update(sessionSegments)
      .set({ audioStatus: "failed", transcriptionStatus: "failed" })
      .where(eq(sessionSegments.sessionId, made.sessionId));
    const segmentLock = await holding(
      sql`select 1 from session_segments where session_id = ${made.sessionId} for update`,
    );
    const clip = markSegmentReady(made.sessionId, made.runId, "clip-1");
    await untilBlocked(1);
    await expect(deleteSession(made.campaignId, made.sessionId, DM, [])).rejects.toThrow(
      "busy with this session",
    );
    await segmentLock.release();
    expect(await clip).toBe("queued");
    expect(await remains(made)).toBe(1);
  });

  it("is refused while the recording is ending, and possible once it has", async () => {
    const made = await recording();
    await recordClip(made, "clip-1");
    await workClip(made, "clip-1");
    await beginClosingSession(made.sessionId, made.runId);
    // The end of the recording holds the run and stops at the session.
    const row = await holding(sql`select 1 from sessions where id = ${made.sessionId} for update`);
    const ended = finishClosingSession(made.sessionId, made.runId);
    await untilBlocked(1);
    await expect(deleteSession(made.campaignId, made.sessionId, DM, [])).rejects.toThrow(
      "busy with this session",
    );
    await row.release();
    await ended;
    expect((await session(made.sessionId)).status).toBe("transcribing");
    await deleteSession(made.campaignId, made.sessionId, DM, []);
    expect(await remains(made)).toBe(0);
  });

  it("charges no trial slot taken by a release that lost to it", async () => {
    process.env.DM_TRIAL_SESSIONS = "0";
    const made = await parkedWithClip();
    process.env.DM_TRIAL_SESSIONS = "1";
    // As releaseRun does before it takes the run.
    expect(await claimInference(made.sessionId)).toBe(true);
    await deleteSession(made.campaignId, made.sessionId, DM, []);
    expect((await getDmAccount(DM))?.trial.used).toBe(0);
  });

  it("charges the slot once Libby has transcribed some of it", async () => {
    const made = await recording();
    process.env.DM_TRIAL_SESSIONS = "1";
    await recordClip(made, "clip-1");
    await recordClip(made, "clip-2", 1);
    expect(await claimInference(made.sessionId)).toBe(true);
    await transcribeClip(made.sessionId, "clip-1");
    const clip = await segment(made.sessionId, "clip-2");
    await parkSegment(clip!.transcriptionJobId!, made.runId, made.sessionId, "clip-2");
    await beginClosingSession(made.sessionId, made.runId);
    await finishClosingSession(made.sessionId, made.runId);
    await deleteSession(made.campaignId, made.sessionId, DM, []);
    expect((await getDmAccount(DM))?.trial.used).toBe(1);
  });

  it("racing its release, is either deleted or started, never both", async () => {
    const made = await parkedWithClip();
    await db.update(users).set({ dmFreeAccessSince: new Date() }).where(eq(users.id, DM));
    const [deleted, released] = await Promise.allSettled([
      deleteSession(made.campaignId, made.sessionId, DM, []),
      releaseRun(made.runId),
    ]);
    expect(released.status).toBe("fulfilled");
    const started = released.status === "fulfilled" && released.value;
    expect(deleted.status).toBe(started ? "rejected" : "fulfilled");
    expect(await remains(made)).toBe(started ? 1 : 0);
  });
});
