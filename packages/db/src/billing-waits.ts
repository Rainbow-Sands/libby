import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import {
  earlierParkedSql,
  earlierWorkingSql,
  mayRunAiSql,
  mayRunWaitSql,
  seenThroughSql,
  sessionCoveredSql,
  type SessionAiWork,
} from "./billing-wait-sql.ts";
import { db } from "./client.ts";
import type { BillingBasis, CampaignBillingWork, ProcessingRunStatus } from "./domain.ts";
import {
  JOB_QUEUES,
  enqueueCampaignBackfill,
  enqueueJob,
  enqueueJobs,
  enqueueRecapLinks,
  enqueueWorldUpdate,
  liveWorldJobSql,
  startJobQueue,
} from "./jobs.ts";
import {
  campaignBillingWaits,
  processingRuns,
  sessionSegments,
  sessions,
  worldUpdates,
} from "./schema.ts";
import { worldHeadActivitySql, worldHeadSql } from "./session-problems.ts";
import { readWithoutJit } from "./stuck-run-check.ts";
import { advanceTranscriptionBarrier, failedForMissingClips } from "./transcription.ts";

// Billing never stops a recording, an upload or a campaign being set up. It
// only holds the AI work: every job asks claimInference before it calls a
// model, and when the DM's billing is inactive the work is parked in Postgres
// and its job ends. Nothing in pg-boss keeps it, so no expiry or retention
// can lose it, and it has no give-up clock.
//
// releaseBillingWaits queues parked work again. It runs when a DM's billing
// becomes active and once a minute in the worker, which also covers whatever
// no event reports: a missed webhook, credit an admin gave from elsewhere, a
// trial slot freed by a failed session, billing turned off.

// Whether Libby may call a model for this session now, claiming what lets her:
// the DM's access, or one of their free trial sessions, taken once for the
// whole session. Asked before every step, so billing that lapses midway holds
// the next step; a trial slot sees its session through its first finished run,
// world update and recap links (`work`), and later runs need billing or a slot
// still free. With
// `inTurn`, also false while an earlier session of the campaign that could
// run is still parked, so recaps are written oldest first.
export async function claimInference(
  sessionId: string,
  options: { inTurn?: boolean; work?: SessionAiWork } = {},
): Promise<boolean> {
  const work = options.work ?? "run";
  const [row] = await db.execute<{
    basis: BillingBasis | null;
    covered: boolean;
    behind: boolean;
    seen_through: boolean;
  }>(sql`
    select ${sessions.billingBasis} as basis, ${sessionCoveredSql()} as covered,
      ${options.inTurn ? earlierParkedSql() : sql`false`} as behind,
      ${seenThroughSql("sessions", work)} as seen_through
    from ${sessions} where ${sessions.id} = ${sessionId}
  `);
  // A session deleted meanwhile is for the caller's own checks to notice.
  if (!row) return true;
  if (row.behind) return false;
  if (row.seen_through) return true;
  if (row.covered) {
    if (!row.basis) {
      await db
        .update(sessions)
        .set({ billingBasis: "access" })
        .where(and(eq(sessions.id, sessionId), isNull(sessions.billingBasis)));
    }
    return true;
  }
  return db.transaction(async (tx) => {
    // One claim at a time per DM, so two sessions can't both take their last
    // trial slot. The count is read after the lock, in a statement of its own.
    await tx.execute(sql`
      select pg_advisory_xact_lock(hashtextextended('dm-trial:' || dm.user_id, 0))
      from (
        select "user_id" from "campaign_members"
        where "role" = 'dm' and "campaign_id" = (
          select ${sessions.campaignId} from ${sessions} where ${sessions.id} = ${sessionId}
        )
        order by "user_id"
      ) dm
    `);
    const claimed = await tx.execute(sql`
      update "sessions" set "billing_basis" = 'trial'
      where "sessions"."id" = ${sessionId} and ${mayRunAiSql("sessions", work)}
      returning "sessions"."id"
    `);
    return claimed.length > 0;
  });
}

// Whether AI work asked of the session now would wait for billing: nothing
// covers a run of it. For what pages and messages say before anything is
// parked.
export async function wouldWaitForBilling(sessionId: string): Promise<boolean> {
  const [row] = await db.execute<{ waits: boolean }>(
    sql`select not ${mayRunAiSql()} as waits from ${sessions} where ${sessions.id} = ${sessionId}`,
  );
  return row?.waits ?? false;
}

export interface StoppedSessionWait {
  campaignId: string;
  // Its first recap would wait for billing: never for a session that finished,
  // or failed for good. One that failed for want of its clips is started again.
  waits: boolean;
  // Some of it is transcribed already.
  transcribed: boolean;
}

// What the message about a stopped recording says of its recap and transcript.
export async function getStoppedSessionWait(sessionId: string): Promise<StoppedSessionWait | null> {
  const [row] = await db.execute<{ [K in keyof StoppedSessionWait]: StoppedSessionWait[K] }>(sql`
    select ${sessions.campaignId} as "campaignId",
      (${sessions.status} not in ('done', 'failed') or ${failedForMissingClips()})
        and not ${mayRunAiSql()} as waits,
      exists (
        select 1 from ${sessionSegments}
        where ${sessionSegments.sessionId} = ${sessions.id}
          and ${sessionSegments.transcriptionStatus} = 'completed'
      ) as transcribed
    from ${sessions} where ${sessions.id} = ${sessionId}`);
  return row ?? null;
}

const NOT_WAITING = { waitingFor: null, waitingSince: null, waitingReasonSince: null, error: null };

// Parks a run at `step` until billing lets it go on. Its hold for the AI
// settings or a provider, if it had one, is over: a later one starts the
// give-up clock (heldTooLong) afresh. A run that moved on is left alone.
// The caller's job must end without queueing another.
export async function parkRun(runId: string, step: ProcessingRunStatus): Promise<void> {
  await db
    .update(processingRuns)
    .set({
      billingWaitingSince: sql`coalesce(${processingRuns.billingWaitingSince}, ${sql.param(new Date(), processingRuns.billingWaitingSince)})`,
      ...NOT_WAITING,
      updatedAt: new Date(),
    })
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, step)));
}

// Parks a clip, and with it its run. A parked clip is pending with no job id;
// the release gives it a new one. That and the run's mark commit together, so
// a release sees both or neither, and one that ran just before leaves the run
// marked for the next.
export async function parkSegment(
  jobId: string,
  runId: string,
  sessionId: string,
  segmentId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const parked = await tx
      .update(sessionSegments)
      .set({
        transcriptionStatus: "pending",
        transcriptionJobId: null,
        error: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.segmentId, segmentId),
          eq(sessionSegments.transcriptionRunId, runId),
          eq(sessionSegments.transcriptionJobId, jobId),
          inArray(sessionSegments.transcriptionStatus, ["pending", "processing"]),
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    if (parked.length === 0) return;
    await tx
      .update(processingRuns)
      .set({
        billingWaitingSince: sql`coalesce(${processingRuns.billingWaitingSince}, ${sql.param(new Date(), processingRuns.billingWaitingSince)})`,
        ...NOT_WAITING,
      })
      .where(
        and(
          eq(processingRuns.id, runId),
          inArray(processingRuns.status, ["recording", "transcribing"]),
        ),
      );
  });
}

// Parks a campaign's world chain, recap links or recap backfill at the
// session it needs billing for. A held world update's give-up clock is
// cleared, as for a run.
export async function parkCampaignWork(
  campaignId: string,
  work: CampaignBillingWork,
  sessionId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(campaignBillingWaits)
      .values({ campaignId, work, sessionId, since: new Date() })
      .onConflictDoUpdate({
        target: [campaignBillingWaits.campaignId, campaignBillingWaits.work],
        set: { sessionId },
      });
    if (work !== "world") return;
    await tx
      .update(worldUpdates)
      .set(NOT_WAITING)
      .where(and(eq(worldUpdates.sessionId, sessionId), eq(worldUpdates.status, "pending")));
  });
}

// Starts a parked run again if billing allows it, at the step it was parked
// at. False when it is not parked any more or still may not run, so any
// number of releases at once start it exactly once: the run's row decides.
export async function releaseRun(runId: string): Promise<boolean> {
  const [parked] = await db
    .select({ sessionId: processingRuns.sessionId })
    .from(processingRuns)
    .where(
      and(eq(processingRuns.id, runId), sql`${processingRuns.billingWaitingSince} is not null`),
    );
  if (!parked || !(await claimInference(parked.sessionId))) return false;
  await startJobQueue();
  return db.transaction(async (tx) => {
    const [run] = await tx
      .update(processingRuns)
      .set({ billingWaitingSince: null, ...NOT_WAITING, updatedAt: new Date() })
      .where(
        and(
          eq(processingRuns.id, runId),
          sql`${processingRuns.billingWaitingSince} is not null`,
          notInArray(processingRuns.status, ["done", "failed"]),
        ),
      )
      .returning({ sessionId: processingRuns.sessionId, status: processingRuns.status });
    if (!run) return false;
    const { sessionId } = run;
    if (run.status === "detecting") {
      await enqueueJob(tx, JOB_QUEUES.detectSpeakers, { sessionId, runId }, randomUUID());
      return true;
    }
    if (run.status !== "recording" && run.status !== "transcribing") {
      await enqueueJob(tx, JOB_QUEUES.advanceProcessingRun, { runId }, randomUUID());
      return true;
    }
    // Only clips without a job: the others are queued or being transcribed.
    const clips = await tx
      .update(sessionSegments)
      .set({ transcriptionJobId: sql`gen_random_uuid()`, updatedAt: new Date() })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.transcriptionRunId, runId),
          eq(sessionSegments.audioStatus, "ready"),
          eq(sessionSegments.transcriptionStatus, "pending"),
          isNull(sessionSegments.transcriptionJobId),
        ),
      )
      .returning({
        segmentId: sessionSegments.segmentId,
        jobId: sessionSegments.transcriptionJobId,
        recordedAt: sessionSegments.recordedAt,
      });
    await enqueueJobs(
      tx,
      JOB_QUEUES.transcribeSegment,
      clips
        .toSorted((a, b) => a.recordedAt.localeCompare(b.recordedAt))
        .map(({ segmentId, jobId }) => ({
          id: jobId!,
          data: { jobId: jobId!, sessionId, runId, segmentId },
        })),
    );
    await advanceTranscriptionBarrier(tx, runId);
    return true;
  });
}

// How long a campaign's world may take over a session before the next parked
// one stops waiting for it. A world update takes minutes.
const WORLD_CATCH_UP_SECONDS = 60 * 60;

const secondsAgo = (seconds: number) =>
  sql`(now() at time zone 'UTC') - make_interval(secs => ${seconds})`;

// Queues parked work that may run now: with `dmUserId`, only in campaigns that
// person DMs. Sessions go oldest first and one at a time per campaign, each
// once the one before it is written and in the world, since its recap reads
// both; the rest follow on later calls. A live recording only needs
// transcribing, so it waits for no turn. One that can't be started is logged
// and tried again next time.
export async function releaseBillingWaits(options: { dmUserId?: string } = {}): Promise<number> {
  const theirs = options.dmUserId
    ? sql`and ${sessions.campaignId} in (
        select "campaign_id" from "campaign_members"
        where "user_id" = ${options.dmUserId} and "role" = 'dm'
      )`
    : sql``;
  let released = 0;

  const work = await db.execute<{ campaign_id: string; work: CampaignBillingWork }>(sql`
    select "wait"."campaign_id", "wait"."work" from ${campaignBillingWaits} "wait"
    left join ${sessions} on ${sessions.id} = "wait"."session_id"
    where ${mayRunWaitSql("sessions")} ${theirs}
    order by "wait"."since"
  `);
  for (const row of work) {
    await attempt(`${row.work} of campaign ${row.campaign_id}`, async () => {
      if (await releaseCampaignWork(row.campaign_id, row.work)) released++;
    });
  }

  const [parked] = await db.execute(sql`
    select 1 from ${processingRuns} where ${processingRuns.billingWaitingSince} is not null limit 1
  `);
  if (!parked) return released;
  const head = worldHeadSql(sql`${sessions}."campaign_id"`);
  const headActivity = worldHeadActivitySql(sql`"head"."id"`, sql`${sessions}."campaign_id"`);
  const runs = await readWithoutJit<{ id: string }>(sql`
    select ${processingRuns.id} as id
    from ${processingRuns} join ${sessions} on ${sessions.activeRunId} = ${processingRuns.id}
    where ${processingRuns.billingWaitingSince} is not null
      and ${mayRunAiSql()} ${theirs}
      and (${processingRuns.status} = 'recording' or not (
        ${earlierParkedSql()} or ${earlierWorkingSql()}
        or exists (
          select 1 from ${sessions} "head" where "head"."id" = ${head}
            and "head"."started_at" < ${sessions.startedAt}
            and (${headActivity} > ${secondsAgo(120)}
              or (${headActivity} > ${secondsAgo(WORLD_CATCH_UP_SECONDS)}
                and ${liveWorldJobSql(sql`${sessions}."campaign_id"`)}))
        )
      ))
    order by ${sessions.startedAt}, ${sessions.id}
  `);
  for (const { id } of runs) {
    await attempt(`run ${id}`, async () => {
      if (await releaseRun(id)) released++;
    });
  }
  return released;
}

async function attempt(what: string, release: () => Promise<void>): Promise<void> {
  try {
    await release();
  } catch (error) {
    console.error(`[billing] could not start the waiting ${what}; will try again:`, error);
  }
}

async function releaseCampaignWork(
  campaignId: string,
  work: CampaignBillingWork,
): Promise<boolean> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(campaignBillingWaits)
      .where(
        and(eq(campaignBillingWaits.campaignId, campaignId), eq(campaignBillingWaits.work, work)),
      )
      .returning({ work: campaignBillingWaits.work });
    if (removed.length === 0) return false;
    // A job already queued for the campaign does as well as a new one.
    if (work === "world") await enqueueWorldUpdate({ campaignId }, 0, tx);
    else if (work === "links") await enqueueRecapLinks({ campaignId }, 0, tx);
    else await enqueueCampaignBackfill({ campaignId }, 0, tx);
    return true;
  });
}

// For whatever may have made a DM's billing active: starts what waited for
// it. Never throws or undoes the change that called it; the worker's sweep
// picks up anything missed within a minute.
export async function billingChanged(dmUserId: string): Promise<void> {
  try {
    await releaseBillingWaits({ dmUserId });
  } catch (error) {
    console.error(`[billing] could not start what waited for DM ${dmUserId}:`, error);
  }
}
