import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type { SessionArtifactKind, SessionArtifactRef } from "./artifacts.ts";
import { db, type DatabaseTransaction } from "./client.ts";
import { enqueueWorldUpdate } from "./jobs.ts";
import {
  mayRunWaitSql,
  parkedRunHoldsWorldSql,
  runBillingWaitSql,
  worldBillingWaitSql,
} from "./billing-wait-sql.ts";
import { utcClockTimestamp } from "./clock.ts";
import { notesHoldLeftOutSql } from "./speaker-naming.ts";
import { laterSessionApplied } from "./world-chain-sql.ts";
import { stalledWorldCampaigns } from "./world-stall-check.ts";
import { newestRunFailed } from "./run-failure.ts";
import { keptResultsSql, transcriptSilentSql, type KeptResults } from "./silent-transcript.ts";
import { quietPendingWorldUpdateSql, quietWorldHeadSql } from "./session-problems.ts";
import { listEarlierRetiredNames } from "./spelling-fixes.ts";
import type { CampaignCastMember } from "./queries.ts";
import {
  campaigns,
  handledWorldHeads,
  processingRuns,
  sessionArtifacts,
  sessions,
  users,
  worldCorrections,
  worldEdits,
  worldPageAvatars,
  worldRecapLinkRuns,
  worldRecapLinks,
  worldPageMoments,
  worldPageRedirects,
  worldPageRevisions,
  worldPages,
  worldUpdates,
} from "./schema.ts";
import type { RecapSections } from "./session-notes.ts";
import type { TableSpeaker } from "./transcript.ts";
import {
  worldPageEditEntries,
  worldPageTimeline,
  type WorldEditPageRecord,
  type WorldPageEditRow,
  type WorldPageHistoryItem,
  type WorldPageMergedAway,
} from "./world-edits.ts";
import { nameKey, type MentionSentence } from "./world-links.ts";
import {
  PERSON_KINDS,
  addPageNames,
  pageNames,
  diffWorldPage,
  planWorldUpdate,
  type StoredWorldPageChange,
  type WorldPageDiff,
  type WorldMoment,
  type WorldPageBefore,
  type WorldPageContent,
  type WorldPageKind,
  type WorldPageState,
  type WorldUpdate,
  type WorldRecap,
  type WorldUpdateReport,
} from "./world.ts";
import type {
  AiWaitReason,
  SessionStatus,
  SessionWaitReason,
  WorldUpdateStatus,
} from "./domain.ts";

type Queryable = typeof db | DatabaseTransaction;

// World updates and hand edits both rewrite pages from what they read, so a
// campaign's world is changed by one of them at a time.
export async function lockWorld(tx: DatabaseTransaction, campaignId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`world:${campaignId}`}))`);
}

export interface WorldSession {
  id: string;
  title: string | null;
  startedAt: Date;
  // 1-based position among the campaign's sessions, oldest first.
  number: number;
}

export async function listWorldSessions(campaignId: string): Promise<WorldSession[]> {
  const rows = await db
    .select({ id: sessions.id, title: sessions.title, startedAt: sessions.startedAt })
    .from(sessions)
    .where(eq(sessions.campaignId, campaignId))
    .orderBy(asc(sessions.startedAt));
  return rows.map((row, index) => ({ ...row, number: index + 1 }));
}

export interface WorldPageSnapshot extends WorldPageState {
  avatarId: string | null;
  memberUserId: string | null;
  createdInSessionId: string;
  // The session whose update wrote this revision.
  revisionSessionId: string;
}

// Bounds name a session rather than a time: started_at keeps microseconds,
// but a Date read back from it keeps only milliseconds, so a bound taken from
// a session's own Date would leave that session out.
export interface WorldBound {
  // Only sessions that started before this session.
  beforeSession?: string;
  // Only sessions that started at or before this session.
  throughSession?: string;
}

// A page's content without its facts, which grow with every session and
// which lists, links and the sidebar never show.
export type WorldPageHeader = Omit<WorldPageContent, "facts">;

export interface WorldPageSummary extends Omit<WorldPageSnapshot, "content"> {
  content: WorldPageHeader;
}

function sessionStartedAt(sessionId: string) {
  return sql`(select bound_session.started_at from ${sessions} bound_session where bound_session.id = ${sessionId})`;
}

function worldBoundConditions(campaignId: string, bound: WorldBound) {
  const conditions = [eq(worldPages.campaignId, campaignId)];
  if (bound.beforeSession) {
    conditions.push(lt(sessions.startedAt, sessionStartedAt(bound.beforeSession)));
  }
  if (bound.throughSession) {
    conditions.push(lte(sessions.startedAt, sessionStartedAt(bound.throughSession)));
  }
  return conditions;
}

// Every page of a campaign as it stood at the bound, like getWorldState, but
// without facts, so only a small part of each revision is read and sent.
export async function getWorldSummary(
  campaignId: string,
  bound: WorldBound = {},
  queryable: Queryable = db,
): Promise<WorldPageSummary[]> {
  const rows = await queryable
    .selectDistinctOn([worldPageRevisions.pageId], {
      id: worldPages.id,
      slug: worldPages.slug,
      kind: worldPages.kind,
      avatarId: worldPages.avatarId,
      memberUserId: worldPages.memberUserId,
      createdInSessionId: worldPages.createdInSessionId,
      revisionSessionId: worldPageRevisions.sessionId,
      content: sql<WorldPageHeader>`${worldPageRevisions.content} - 'facts'`,
    })
    .from(worldPageRevisions)
    .innerJoin(worldPages, eq(worldPageRevisions.pageId, worldPages.id))
    .innerJoin(sessions, eq(worldPageRevisions.sessionId, sessions.id))
    .where(and(...worldBoundConditions(campaignId, bound)))
    .orderBy(worldPageRevisions.pageId, desc(sessions.startedAt));
  return rows.toSorted((a, b) => a.content.name.localeCompare(b.content.name));
}

// Every page of a campaign as it stood at the bound: the newest revision of
// each page from a session inside it. Without a bound, the current world.
export async function getWorldState(
  campaignId: string,
  bound: WorldBound = {},
  queryable: Queryable = db,
): Promise<WorldPageSnapshot[]> {
  const conditions = worldBoundConditions(campaignId, bound);

  const rows = await queryable
    .selectDistinctOn([worldPageRevisions.pageId], {
      id: worldPages.id,
      slug: worldPages.slug,
      kind: worldPages.kind,
      avatarId: worldPages.avatarId,
      memberUserId: worldPages.memberUserId,
      createdInSessionId: worldPages.createdInSessionId,
      revisionSessionId: worldPageRevisions.sessionId,
      content: worldPageRevisions.content,
    })
    .from(worldPageRevisions)
    .innerJoin(worldPages, eq(worldPageRevisions.pageId, worldPages.id))
    .innerJoin(sessions, eq(worldPageRevisions.sessionId, sessions.id))
    .where(and(...conditions))
    .orderBy(worldPageRevisions.pageId, desc(sessions.startedAt));
  return rows.toSorted((a, b) => a.content.name.localeCompare(b.content.name));
}

// The world as it stood when the given session began, for prompts. Later
// sessions are excluded so regenerating an old session cannot leak spoilers.
export async function getWorldBeforeSession(
  campaignId: string,
  sessionId: string,
): Promise<WorldPageSnapshot[]> {
  return getWorldState(campaignId, { beforeSession: sessionId });
}

export type WorldStep =
  | { kind: "waiting"; sessionId: string }
  // The session the chain needs first is waiting for the DM's billing.
  | { kind: "billing"; sessionId: string }
  | {
      kind: "next";
      sessionId: string;
      startedAt: Date;
      ledgerArtifact: SessionArtifactRef;
      recapSections: RecapSections | null;
      // The world version (see worldVersion) read before anything else, to
      // hand back to recordWorldUpdate.
      worldVersion: string | null;
      // Who was heard in the session, from the recap's table stats, so the
      // world update can tell guests from members.
      speakers: TableSpeaker[];
    }
  // The session predates session ledgers; a recap backfill gives it one and
  // then resumes the world.
  | { kind: "needs-recap"; sessionId: string }
  | { kind: "skip"; sessionId: string }
  | { kind: "finished" };

// Started time of the newest session whose world update wrote to the world
// (done), or -infinity when there is none. Skipped and failed updates wrote
// nothing, so a session older than them can still be applied in order.
function latestAppliedStart(campaignId: string) {
  return sql`coalesce((
    select max(applied_session.started_at)
    from ${worldUpdates} applied
    join ${sessions} applied_session on applied_session.id = applied.session_id
    where applied.campaign_id = ${campaignId} and applied.status = 'done'
  ), '-infinity'::timestamp)`;
}

// Finished sessions the world can still apply: never settled, and newer than
// the newest applied one. Shared by nextWorldStep and recordWorldUpdate's
// check that no earlier session should go first.
function eligibleForWorld(campaignId: string) {
  return and(
    eq(sessions.campaignId, campaignId),
    eq(sessions.status, "done"),
    sql`not exists (
      select 1 from ${worldUpdates}
      where ${worldUpdates.sessionId} = ${sessions.id} and ${worldUpdates.status} <> 'pending'
    )`,
    gt(sessions.startedAt, latestAppliedStart(campaignId)),
  );
}

// The campaign's sessions with a run in progress, oldest first, whether each
// is parked for billing, and if so whether the world still needs it and
// whether it waits for a subscription ("billing") or only for its turn.
function activeRunSessions(campaignId: string) {
  return db
    .select({
      id: sessions.id,
      startedAt: sessions.startedAt,
      parked: sql<boolean>`${processingRuns.billingWaitingSince} is not null`,
      needed: parkedRunHoldsWorldSql(),
      billingWait: runBillingWaitSql(),
    })
    .from(sessions)
    .leftJoin(processingRuns, eq(processingRuns.id, sessions.activeRunId))
    .where(and(eq(sessions.campaignId, campaignId), isNotNull(sessions.activeRunId)))
    .orderBy(asc(sessions.startedAt));
}

// Sessions update the world strictly oldest first, each reading the world the
// previous one left. A session is eligible only after the newest session
// already applied, so a session that finishes late (a failure retried much
// later) never rewrites history and stays out of the world. A failed
// update an admin retries (retryWorldUpdate) is eligible again only while no
// later session has been applied.
//
// A run in progress holds the chain up, except one waiting for billing: a
// later session's is ignored (it may wait for months, and this session goes
// first anyway), as is a rewrite of a session the world has or can write
// already (parkedRunHoldsWorldSql). Any other parks the chain with it, since
// the world is only ever written in order.
export async function nextWorldStep(campaignId: string): Promise<WorldStep> {
  const [active, version] = await Promise.all([
    activeRunSessions(campaignId),
    worldVersion(db, campaignId),
  ]);
  const working = active.find((session) => !session.parked);
  if (working) return { kind: "waiting", sessionId: working.id };

  const [candidate] = await db
    .select({
      id: sessions.id,
      startedAt: sessions.startedAt,
      recapSections: sessions.recapSections,
      // A recap backfill that failed leaves the session done without a
      // recap, and the backfill passes over it, so the world does too.
      regenerationFailed: newestRunFailed(),
      silent: transcriptSilentSql(),
      notesWithheld: notesHoldLeftOutSql(),
    })
    .from(sessions)
    .where(eligibleForWorld(campaignId))
    // The id breaks ties the way the failures page's worldHeadSql does.
    .orderBy(asc(sessions.startedAt), asc(sessions.id))
    .limit(1);
  if (!candidate) return { kind: "finished" };
  const parked = active.find(
    (session) => session.needed && session.startedAt <= candidate.startedAt,
  );
  if (parked) return { kind: "billing", sessionId: parked.id };

  const artifacts = await db
    .select()
    .from(sessionArtifacts)
    .where(
      and(
        eq(sessionArtifacts.sessionId, candidate.id),
        eq(sessionArtifacts.isCurrent, true),
        inArray(sessionArtifacts.kind, ["transcript", "session_ledger"]),
      ),
    );
  // Notes that may hold what a voice left out since said are none.
  const ledger = candidate.notesWithheld
    ? undefined
    : artifacts.find((artifact) => artifact.kind === "session_ledger");
  const kind = candidateStep({
    hasLedger: Boolean(ledger),
    hasTranscript: artifacts.some((artifact) => artifact.kind === "transcript"),
    silent: candidate.silent,
    hasRecap: Boolean(candidate.recapSections),
    regenerationFailed: candidate.regenerationFailed,
  });
  if (kind === "next" && ledger) {
    return {
      kind: "next",
      sessionId: candidate.id,
      startedAt: candidate.startedAt,
      ledgerArtifact: {
        id: ledger.id,
        kind: "session_ledger",
        bucket: ledger.bucket,
        objectKey: ledger.objectKey,
        contentType: ledger.contentType,
        formatVersion: ledger.formatVersion,
        byteSize: ledger.byteSize,
        sha256: ledger.sha256,
      },
      recapSections: candidate.recapSections?.sections ?? null,
      worldVersion: version,
      speakers: (candidate.recapSections?.stats.speakers ?? []).map(({ userId, name }) => ({
        userId,
        name,
      })),
    };
  }
  return { kind: kind === "needs-recap" ? kind : "skip", sessionId: candidate.id };
}

// What the world chain does with its next eligible session: write it from its
// ledger, stop until a recap backfill gives it one (a session from before
// ledgers), or skip it. One whose transcript has no lines (silent) never gets
// a ledger, so it is skipped rather than waited for; a voice brought back
// later puts it back in the chain (publishRun). Shared by nextWorldStep and getWorldProgress; the
// failures page's worldNeedsRecapSql says "needs-recap" in SQL by the same
// rule, so change both together.
function candidateStep(candidate: {
  hasLedger: boolean;
  hasTranscript: boolean;
  silent: boolean;
  hasRecap: boolean;
  regenerationFailed: boolean;
}): "next" | "needs-recap" | "skip" {
  if (candidate.hasLedger) return "next";
  const { hasTranscript, silent, hasRecap, regenerationFailed } = candidate;
  return hasTranscript && !silent && !hasRecap && !regenerationFailed ? "needs-recap" : "skip";
}

async function settledWorldUpdate(tx: DatabaseTransaction, sessionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ status: worldUpdates.status })
    .from(worldUpdates)
    .where(eq(worldUpdates.sessionId, sessionId))
    .for("update");
  return Boolean(row && row.status !== "pending");
}

export async function markWorldUpdateSkipped(campaignId: string, sessionId: string) {
  await db
    .insert(worldUpdates)
    .values({ sessionId, campaignId, status: "skipped" })
    .onConflictDoUpdate({
      target: worldUpdates.sessionId,
      // A skipped update is held for nothing, so a hold's time (kept through
      // ordinary failures) goes with it.
      set: {
        status: "skipped",
        waitingFor: null,
        waitingSince: null,
        waitingReasonSince: null,
        updatedAt: utcClockTimestamp(),
      },
      setWhere: eq(worldUpdates.status, "pending"),
    });
}

// Counts a failed attempt, ending a hold's reason but not its time (see
// interruptProcessingRunWait for runs). After maxAttempts the session is marked failed and
// the world moves on without it, so one bad session cannot stall a campaign;
// an admin can retry it (retryWorldUpdate). Returns the status and the
// attempts spent so far, or null when the update was already settled (another
// delivery applied it) and nothing was counted.
export async function recordWorldUpdateFailure(
  campaignId: string,
  sessionId: string,
  message: string,
  maxAttempts: number,
): Promise<{ status: WorldUpdateStatus; attempts: number } | null> {
  const [row] = await db
    .insert(worldUpdates)
    .values({
      sessionId,
      campaignId,
      status: maxAttempts <= 1 ? "failed" : "pending",
      attempts: 1,
      error: message,
    })
    .onConflictDoUpdate({
      target: worldUpdates.sessionId,
      set: {
        attempts: sql`${worldUpdates.attempts} + 1`,
        status: sql`case when ${worldUpdates.attempts} + 1 >= ${maxAttempts} then 'failed' else 'pending' end`,
        error: message,
        // No longer held but spending attempts, so it stops saying it waits.
        // The hold's time stays while the update is still pending: it has not
        // got past the trouble, so if it is held again the give-up clock (the
        // worker's heldTooLong) goes on from the first hold. Only applying the
        // update (recordWorldUpdate), or its giving up, clears it.
        waitingFor: null,
        waitingSince: sql`case when ${worldUpdates.attempts} + 1 >= ${maxAttempts} then null else ${worldUpdates.waitingSince} end`,
        waitingReasonSince: null,
        updatedAt: utcClockTimestamp(),
      },
      setWhere: eq(worldUpdates.status, "pending"),
    })
    .returning({ status: worldUpdates.status, attempts: worldUpdates.attempts });
  return row ?? null;
}

// Whether an admin can retry a session's failed world update: "available",
// "later-sessions" when a later session has been applied since (see
// laterSessionApplied; also while it is regenerated, which changes nothing
// about that), or "session-unfinished" while the session itself is
// not done (failed) or a run is regenerating it (it stays done meanwhile),
// which the chain would pass over or wait for.
export type WorldUpdateRetry = "available" | "later-sessions" | "session-unfinished";

export { laterSessionApplied };

export const worldUpdateRetry = sql<WorldUpdateRetry>`case
  when ${laterSessionApplied} then 'later-sessions'
  when ${sessions.status} <> 'done' or ${sessions.activeRunId} is not null then 'session-unfinished'
  else 'available'
end`;

// Null when the session's world update has not failed.
export async function getWorldUpdateRetry(sessionId: string): Promise<WorldUpdateRetry | null> {
  const [row] = await db
    .select({ retry: worldUpdateRetry })
    .from(worldUpdates)
    .innerJoin(sessions, eq(sessions.id, worldUpdates.sessionId))
    .where(and(eq(worldUpdates.sessionId, sessionId), eq(worldUpdates.status, "failed")));
  return row?.retry ?? null;
}

// What happens to a session's failed world update when the run regenerating
// it publishes a new ledger (completeProcessingRun): "available" when the
// run will put it back in the chain, as no later session's update is applied
// or still pending; "later-sessions" when a later one has been applied, so
// it stays out of the world; "later-pending" when a later one is
// still pending and may be applied first, so neither is sure yet. Null when
// the update has not failed. A run that writes no new ledger leaves it failed.
export type WorldUpdateAfterRegeneration = "available" | "later-sessions" | "later-pending";

const laterSessionPending = sql`exists (
  select 1 from ${worldUpdates} later
  join ${sessions} later_session on later_session.id = later.session_id
  where later.campaign_id = ${worldUpdates.campaignId}
    and later.status = 'pending'
    and later_session.started_at > ${sessions.startedAt}
)`;

export async function getWorldUpdateAfterRegeneration(
  sessionId: string,
): Promise<WorldUpdateAfterRegeneration | null> {
  const [row] = await db
    .select({
      after: sql<WorldUpdateAfterRegeneration>`case
        when ${laterSessionApplied} then 'later-sessions'
        when ${laterSessionPending} then 'later-pending'
        else 'available'
      end`,
    })
    .from(worldUpdates)
    .innerJoin(sessions, eq(sessions.id, worldUpdates.sessionId))
    .where(and(eq(worldUpdates.sessionId, sessionId), eq(worldUpdates.status, "failed")));
  return row?.after ?? null;
}

export type RetryWorldUpdateResult =
  | { kind: "queued"; campaignId: string }
  | { kind: "not-failed" }
  | { kind: Exclude<WorldUpdateRetry, "available"> };

// Puts a failed world update back in the chain with a fresh set of attempts
// and wakes the campaign's world chain in the
// same transaction. Only while the session is done and no later session has
// been applied: the chain then picks it up next, in order, and
// recordWorldUpdate holds back a later session already being written. A
// pending update is left as it is and reported queued.
export async function retryWorldUpdate(sessionId: string): Promise<RetryWorldUpdateResult> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ campaignId: worldUpdates.campaignId, status: worldUpdates.status })
      .from(worldUpdates)
      .where(eq(worldUpdates.sessionId, sessionId));
    if (!current) return { kind: "not-failed" };
    if (current.status === "pending") return { kind: "queued", campaignId: current.campaignId };
    if (current.status !== "failed") return { kind: "not-failed" };
    // Under the world lock, no later session can be applied between the check
    // and the reset.
    await lockWorld(tx, current.campaignId);
    return requeueWorldUpdate(tx, sessionId, current.campaignId);
  });
}

// The reset itself, under the world lock the caller holds: locks the update's
// row, so a failure being recorded concurrently lands first or waits, and
// resets a failed update only while worldUpdateRetry says "available", and enqueues the
// campaign's world job in the same transaction. A run that publishes new
// results for the session calls it too (completeProcessingRun), so the world
// reads the new ledger and recap without an admin retrying by hand. The reset
// happens once: a second call finds the update pending and changes nothing.
// Such a run also passes "skipped": the world skipped the session because it
// had no ledger, and now it has one.
export async function requeueWorldUpdate(
  tx: DatabaseTransaction,
  sessionId: string,
  campaignId: string,
  from: readonly WorldUpdateStatus[] = ["failed"],
): Promise<RetryWorldUpdateResult> {
  const [row] = await tx
    .select({ status: worldUpdates.status, retry: worldUpdateRetry })
    .from(worldUpdates)
    .innerJoin(sessions, eq(sessions.id, worldUpdates.sessionId))
    .where(eq(worldUpdates.sessionId, sessionId))
    .for("update", { of: worldUpdates });
  if (!row || !from.includes(row.status)) return { kind: "not-failed" };
  if (row.retry !== "available") return { kind: row.retry };
  await tx
    .update(worldUpdates)
    .set({
      status: "pending",
      attempts: 0,
      error: null,
      waitingFor: null,
      waitingSince: null,
      waitingReasonSince: null,
      updatedAt: new Date(),
    })
    .where(eq(worldUpdates.sessionId, sessionId));
  // The queue keeps one world job per campaign, so this never runs two.
  await enqueueWorldUpdate({ campaignId }, 0, tx);
  return { kind: "queued", campaignId };
}

// Puts a session the world skipped because its notes held a left out voice back
// in the chain once the voice is brought back and they can be used as they are,
// with no run to do it. The caller holds the world lock.
export async function rejoinWorld(
  tx: DatabaseTransaction,
  sessionId: string,
  campaignId: string,
): Promise<void> {
  const [session] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        currentArtifact("session_ledger"),
        sql`not ${notesHoldLeftOutSql()}`,
      ),
    );
  if (session) await requeueWorldUpdate(tx, sessionId, campaignId, ["skipped"]);
}

export interface FailedWorldUpdate {
  sessionId: string;
  sessionTitle: string | null;
  sessionStartedAt: Date;
  campaignId: string;
  campaignName: string;
  // The last error, as the worker recorded it.
  error: string | null;
  attempts: number;
  failedAt: Date;
  // Whether retryWorldUpdate can put it back in the chain.
  retry: WorldUpdateRetry;
  kept: KeptResults;
}

// Every world update that gave up, oldest first, for the admin failures view.
export async function listFailedWorldUpdates(): Promise<FailedWorldUpdate[]> {
  return db
    .select({
      sessionId: sessions.id,
      sessionTitle: sessions.title,
      sessionStartedAt: sessions.startedAt,
      campaignId: campaigns.id,
      campaignName: campaigns.name,
      error: worldUpdates.error,
      attempts: worldUpdates.attempts,
      failedAt: worldUpdates.updatedAt,
      retry: worldUpdateRetry,
      kept: keptResultsSql(),
    })
    .from(worldUpdates)
    .innerJoin(sessions, eq(sessions.id, worldUpdates.sessionId))
    .innerJoin(campaigns, eq(campaigns.id, worldUpdates.campaignId))
    .where(eq(worldUpdates.status, "failed"))
    .orderBy(asc(worldUpdates.updatedAt));
}

// Where a campaign's world chain stands, for the world index while it has no
// pages: the session it writes next (held while waitingFor is set, stalled
// when the failures page lists its world update stuck: withWorldStalls' rule,
// with waitingFor null), what it is waiting on first, the sessions whose update gave up, oldest first, and
// the oldest session still being recorded or recapped. Failed updates don't
// stop the chain; later sessions are still written. blockedBy follows
// nextWorldStep: nothing is written while any session of the campaign has a
// run in progress ("active-run", naming that session), and a session from
// before ledgers waits for a recap backfill ("needs-recap", naming itself).
// stopped is set when the session has no world update and the failures page
// lists the chain stuck there (listStuckWorldUpdates' "not-started" and
// "needs-recap" stages: quietWorldHeadSql, then no live world or backfill job
// through the same memo as stalled): nothing is writing it, whatever
// blockedBy says. Like stalled, the memo's answer is kept for a minute
// (lostWorldJobs), so either may briefly disagree with /admin/failures when a
// world job comes or goes without the chain moving; an admin's restart
// clears it at once.
export interface WorldProgress {
  writing: {
    sessionId: string;
    waitingFor: SessionWaitReason | null;
    stalled: boolean;
    // waitsForBilling: what it is blocked by waits for a subscription.
    blockedBy: {
      sessionId: string;
      reason: "active-run" | "needs-recap";
      waitsForBilling: boolean;
    } | null;
    stopped: WorldHeadStop | null;
    kept: KeptResults;
  } | null;
  failed: { sessionId: string; retry: WorldUpdateRetry; kept: KeptResults }[];
  unfinishedSessionId: string | null;
  // The unfinished session's recap waits for a subscription.
  unfinishedWaitsForBilling: boolean;
  // The first session the world can't have until a subscription is active for
  // the campaign, and whether later ones wait behind it.
  billingHold: { sessionId: string; laterSessions: boolean } | null;
}

export interface WorldHeadStop {
  stage: "not-started" | "needs-recap";
  // An admin marked this "needs-recap" stop handled (markWorldHeadHandled),
  // leaving it as it is. Never set for "not-started".
  handled: boolean;
}

const currentArtifact = (kind: SessionArtifactKind) => sql<boolean>`exists (
  select 1 from ${sessionArtifacts}
  where ${sessionArtifacts.sessionId} = ${sessions.id}
    and ${sessionArtifacts.isCurrent} = true
    and ${sessionArtifacts.kind} = ${kind}
)`;

export async function getWorldProgress(campaignId: string): Promise<WorldProgress> {
  const [[candidate], activeRuns, failed, [unfinished], [newest]] = await Promise.all([
    db
      .select({
        sessionId: sessions.id,
        startedAt: sessions.startedAt,
        waitingFor: sql<SessionWaitReason | null>`coalesce(${worldBillingWaitSql()}, ${worldUpdates.waitingFor})`,
        // Null without a world update (left join).
        worldStall: sql<boolean | null>`${quietPendingWorldUpdateSql()}`,
        headStall: quietWorldHeadSql(sessions.id, sql`${campaignId}`),
        headHandled: sql<boolean>`exists (
          select 1 from ${handledWorldHeads}
          where ${handledWorldHeads.campaignId} = ${campaignId}
            and ${handledWorldHeads.sessionId} = ${sessions.id}
        )`,
        kept: keptResultsSql(),
        hasLedger: currentArtifact("session_ledger"),
        hasTranscript: currentArtifact("transcript"),
        hasRecap: sql<boolean>`${sessions.recapSections} is not null`,
        regenerationFailed: newestRunFailed(),
        silent: transcriptSilentSql(),
        // The recap backfill stopped here until a subscription is active.
        backfillWaits: sql<boolean>`exists (
          select 1 from "campaign_billing_waits" "wait"
          where "wait"."session_id" = "sessions"."id" and "wait"."work" = 'backfill'
            and not ${mayRunWaitSql("sessions")}
        )`,
      })
      .from(sessions)
      .leftJoin(worldUpdates, eq(worldUpdates.sessionId, sessions.id))
      .where(eligibleForWorld(campaignId))
      .orderBy(asc(sessions.startedAt), asc(sessions.id))
      .limit(1),
    activeRunSessions(campaignId),
    db
      .select({ sessionId: sessions.id, retry: worldUpdateRetry, kept: keptResultsSql() })
      .from(worldUpdates)
      .innerJoin(sessions, eq(sessions.id, worldUpdates.sessionId))
      .where(and(eq(worldUpdates.campaignId, campaignId), eq(worldUpdates.status, "failed")))
      .orderBy(asc(sessions.startedAt)),
    db
      .select({ sessionId: sessions.id })
      .from(sessions)
      // One the world has gone past adds nothing any more.
      .where(
        and(
          eq(sessions.campaignId, campaignId),
          inArray(sessions.status, SESSION_UNFINISHED),
          gt(sessions.startedAt, latestAppliedStart(campaignId)),
        ),
      )
      .orderBy(asc(sessions.startedAt))
      .limit(1),
    db
      .select({ startedAt: sessions.startedAt })
      .from(sessions)
      // The newest session still to be added, so not one that failed.
      .where(
        and(
          eq(sessions.campaignId, campaignId),
          or(inArray(sessions.status, SESSION_UNFINISHED), eligibleForWorld(campaignId)),
        ),
      )
      .orderBy(desc(sessions.startedAt))
      .limit(1),
  ]);
  // Not every session waiting for billing holds it up (nextWorldStep).
  const active = activeRuns.find(
    (session) =>
      !session.parked || !candidate || (session.needed && session.startedAt <= candidate.startedAt),
  );
  const blockedBy = active
    ? {
        sessionId: active.id,
        reason: "active-run" as const,
        waitsForBilling: active.billingWait === "billing",
      }
    : candidate && candidateStep(candidate) === "needs-recap"
      ? {
          sessionId: candidate.sessionId,
          reason: "needs-recap" as const,
          waitsForBilling: candidate.backfillWaits,
        }
      : null;
  // The world is written in order, so the earliest is what holds it up.
  const held = [
    ...activeRuns
      .filter((session) => session.parked && session.needed && session.billingWait === "billing")
      .map((session) => ({ sessionId: session.id, startedAt: session.startedAt })),
    ...(candidate && (candidate.waitingFor === "billing" || candidate.backfillWaits)
      ? [candidate]
      : []),
  ].toSorted((a, b) => a.startedAt.getTime() - b.startedAt.getTime())[0];
  // Only a quiet pending update costs a look at the job table, through the
  // same memo as the session pages.
  // Likewise a quiet stop at a session with no world update (which means no
  // run is in progress, so blockedBy is at most its own "needs-recap").
  const lookup =
    (candidate?.worldStall === true && !blockedBy) || candidate?.headStall === true
      ? (await stalledWorldCampaigns([campaignId])).has(campaignId)
      : false;
  const stalled = candidate?.worldStall === true && !blockedBy && lookup;
  const stage =
    candidate && candidateStep(candidate) === "needs-recap" ? "needs-recap" : "not-started";
  const stopped: WorldHeadStop | null =
    candidate?.headStall === true && lookup
      ? {
          stage,
          handled: stage === "needs-recap" && candidate.headHandled,
        }
      : null;
  return {
    writing: candidate
      ? {
          sessionId: candidate.sessionId,
          waitingFor: stalled ? null : candidate.waitingFor,
          stalled,
          blockedBy,
          stopped,
          kept: candidate.kept,
        }
      : null,
    failed,
    unfinishedSessionId: unfinished?.sessionId ?? null,
    unfinishedWaitsForBilling: activeRuns.some(
      (session) => session.id === unfinished?.sessionId && session.billingWait === "billing",
    ),
    billingHold: held
      ? {
          sessionId: held.sessionId,
          laterSessions: newest !== undefined && newest.startedAt > held.startedAt,
        }
      : null,
  };
}

const SESSION_UNFINISHED: SessionStatus[] = [
  "recording",
  "detecting",
  "closing",
  "transcribing",
  "summarizing",
];

// Holds a session's world update while no model is set for it, or its
// provider cannot be reached, without spending its attempts, so it carries on
// once that is fixed. The campaign's later sessions wait behind it, as they
// always do. Returns whether this call began the wait and when the wait began,
// or null when the update is no longer pending.
//
// The wait begins when the update was not held before this call: its first
// hold, or a hold after an ordinary failure ended the last one
// (recordWorldUpdateFailure). A hold after a failure keeps the first hold's
// time (the give-up clock), but is a new wait, so the worker logs it again,
// once. The old reason is read in the same statement; the campaign's world
// chain runs one job at a time, so nothing else holds this update meanwhile.
export async function waitWorldUpdate(
  campaignId: string,
  sessionId: string,
  reason: AiWaitReason,
  message: string,
): Promise<{ began: boolean; since: Date } | null> {
  const now = sql.param(new Date(), worldUpdates.waitingSince);
  const w = worldUpdates;
  const [row] = await db.execute<{ since_ms: number | null; began: boolean }>(sql`
    with held_before as (
      select ${w.waitingFor} as waiting_for from ${w} where ${w.sessionId} = ${sessionId}
    )
    insert into ${w} (session_id, campaign_id, status, error, waiting_for, waiting_since,
      waiting_reason_since)
    values (${sessionId}, ${campaignId}, 'pending', ${message}, ${reason}, ${now}, ${now})
    on conflict (session_id) do update set
      error = excluded.error,
      waiting_for = excluded.waiting_for,
      waiting_since = coalesce(${w.waitingSince}, excluded.waiting_since),
      -- Restarts with each new reason, as markProcessingRunWaiting's does.
      waiting_reason_since = case
        when ${w.waitingFor} is not distinct from excluded.waiting_for
          then coalesce(${w.waitingReasonSince}, excluded.waiting_reason_since)
        else excluded.waiting_reason_since
      end,
      updated_at = ${utcClockTimestamp()}
    where ${w.status} = 'pending'
    returning (extract(epoch from ${w.waitingSince}) * 1000)::float8 as since_ms,
      (select waiting_for from held_before) is null as began
  `);
  if (row?.since_ms == null) return null;
  return { began: row.began, since: new Date(row.since_ms) };
}

function characterOwner(name: string, cast: CampaignCastMember[]): string | null {
  const key = nameKey(name);
  return cast.find((member) => nameKey(member.characterName) === key)?.userId ?? null;
}

// The newest time one of a campaign's world updates was applied (done), as
// Postgres prints it. Updates are applied one at a time, oldest session first,
// so it only moves back when a deleted session takes its update out of the
// world. Other rows are left out: they write nothing to the world, and a wait,
// a failed attempt or an admin's retry restamps them.
export async function worldVersion(
  queryable: typeof db | DatabaseTransaction,
  campaignId: string,
): Promise<string | null> {
  const [row] = await queryable
    .select({ at: sql<string | null>`max(${worldUpdates.updatedAt})::text` })
    .from(worldUpdates)
    .where(and(eq(worldUpdates.campaignId, campaignId), eq(worldUpdates.status, "done")));
  return row?.at ?? null;
}

// recorded: written. settled: the session was already settled, nothing
// written. earlier: an earlier session became eligible while this one was
// written (an admin retried its failed update), so it goes first and this one
// is read again on top of it; nothing written. stale: the session is gone, or the world was taken back since
// basedOn was read, so the update was computed from a world that no longer
// exists; nothing written, and the step should start again.
export type WorldUpdateOutcome = "recorded" | "settled" | "earlier" | "stale";

// Applies one session's world update, computed from the world as it stood at
// basedOn (the worldVersion nextWorldStep read). The plan is recomputed from
// the world read inside this transaction, so a redelivered job writes the same
// result once and a settled session is never applied twice.
export async function recordWorldUpdate(
  campaignId: string,
  sessionId: string,
  update: WorldUpdate,
  recap: WorldRecap,
  cast: CampaignCastMember[],
  basedOn: string | null,
): Promise<WorldUpdateOutcome> {
  return db.transaction(async (tx) => {
    await lockWorld(tx, campaignId);
    // Deleting a session takes the same lock, so neither can change under us.
    const [session] = await tx
      .select({ id: sessions.id, notesWithheld: notesHoldLeftOutSql() })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    // Nor can a voice be left out: saving names takes the lock as well. One
    // left out since the notes were read makes them unusable.
    if (!session || session.notesWithheld) return "stale";
    if (await settledWorldUpdate(tx, sessionId)) return "settled";
    if ((await worldVersion(tx, campaignId)) !== basedOn) return "stale";
    await tx
      .insert(worldUpdates)
      .values({ sessionId, campaignId, status: "pending" })
      .onConflictDoNothing();
    const [earlier] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eligibleForWorld(campaignId), lt(sessions.startedAt, sessionStartedAt(sessionId))))
      .limit(1);
    if (earlier) return "earlier";

    const existing = await getWorldState(campaignId, {}, tx);
    const pageIds = new Map(existing.map((page) => [page.slug, page.id]));
    const before = new Map(existing.map((page) => [page.slug, page.content]));
    const changes: StoredWorldPageChange[] = [];
    // Pages edited before revisions kept their retired names get them from
    // the edits, read afresh each time, so nothing stored is rewritten.
    const [redirectSlugs, earlierRetired] = await Promise.all([
      worldRedirectSlugs(campaignId, tx),
      listEarlierRetiredNames(
        campaignId,
        new Map(existing.map((page) => [page.id, page.slug])),
        tx,
      ),
    ]);
    const plan = planWorldUpdate(existing, update, sessionId, recap, redirectSlugs, earlierRetired);

    // Each kind of write is one statement for all pages, not one per page.
    const newPages = plan.pages.filter((page) => !pageIds.has(page.slug));
    const created = newPages.length
      ? await tx
          .insert(worldPages)
          .values(
            newPages.map((page) => ({
              campaignId,
              slug: page.slug,
              kind: page.kind,
              memberUserId:
                page.kind === "character" ? characterOwner(page.content.name, cast) : null,
              createdInSessionId: sessionId,
            })),
          )
          .returning({ id: worldPages.id, slug: worldPages.slug })
      : [];
    for (const row of created) pageIds.set(row.slug, row.id);

    // The rewritten pages' rows as they stand, so deleting this session can
    // put back what the statements below change.
    const rewrittenIds = plan.pages.flatMap((page) =>
      before.has(page.slug) ? [pageIds.get(page.slug)!] : [],
    );
    const pagesBefore: WorldPageBefore[] = rewrittenIds.length
      ? await tx
          .select({
            id: worldPages.id,
            kind: worldPages.kind,
            memberUserId: worldPages.memberUserId,
            updatedAt: sql<string>`${worldPages.updatedAt}::text`,
          })
          .from(worldPages)
          .where(inArray(worldPages.id, rewrittenIds))
      : [];

    // Kinds only change from "other" to something specific, which is rare, so
    // one statement per page is fine here.
    const kinds = new Map(existing.map((page) => [page.slug, page.kind]));
    for (const page of plan.pages) {
      const id = pageIds.get(page.slug);
      if (!id || !kinds.has(page.slug) || kinds.get(page.slug) === page.kind) continue;
      await tx
        .update(worldPages)
        .set({
          kind: page.kind,
          ...(page.kind === "character"
            ? { memberUserId: characterOwner(page.content.name, cast) }
            : {}),
        })
        .where(eq(worldPages.id, id));
    }

    if (rewrittenIds.length) {
      await tx
        .update(worldPages)
        .set({ updatedAt: utcClockTimestamp() })
        .where(inArray(worldPages.id, rewrittenIds));
    }

    for (const page of plan.pages) {
      changes.push({
        pageId: pageIds.get(page.slug)!,
        created: !before.has(page.slug),
        ...diffWorldPage(sessionId, page.content, before.get(page.slug) ?? null),
      });
    }
    if (plan.pages.length) {
      await tx
        .insert(worldPageRevisions)
        .values(
          plan.pages.map((page) => ({
            pageId: pageIds.get(page.slug)!,
            sessionId,
            content: page.content,
          })),
        )
        .onConflictDoUpdate({
          target: [worldPageRevisions.pageId, worldPageRevisions.sessionId],
          set: { content: sql`excluded.content` },
        });
    }

    const moments = plan.moments.flatMap((moment) => {
      const pageId = pageIds.get(moment.slug);
      return pageId
        ? [{ pageId, sessionId, position: moment.position, moment: moment.moment }]
        : [];
    });
    if (moments.length) {
      await tx.insert(worldPageMoments).values(moments).onConflictDoNothing();
    }

    await tx
      .update(worldUpdates)
      // The database's clock at the write, under the world lock, so a page's
      // history orders it exactly against hand edits.
      .set({
        status: "done",
        report: plan.report,
        changes,
        pagesBefore,
        error: null,
        waitingFor: null,
        waitingSince: null,
        waitingReasonSince: null,
        updatedAt: utcClockTimestamp(),
      })
      .where(eq(worldUpdates.sessionId, sessionId));
    return "recorded";
  });
}

export interface WorldPageLink {
  slug: string;
  kind: WorldPageKind;
  name: string;
  avatarId: string | null;
}

function toLink(page: WorldPageSummary): WorldPageLink {
  return { slug: page.slug, kind: page.kind, name: page.content.name, avatarId: page.avatarId };
}

export interface WorldPageRevisionSummary {
  sessionId: string;
  sessionTitle: string | null;
  startedAt: Date;
  // When the session's world update wrote this revision.
  writtenAt: Date;
  factsAdded: number;
  factsSuperseded: number;
  created: boolean;
}

export interface WorldPageDetail {
  id: string;
  slug: string;
  kind: WorldPageKind;
  avatarId: string | null;
  memberUserId: string | null;
  createdInSessionId: string;
  // Null when the page did not exist yet at the requested session.
  content: WorldPageContent | null;
  revisionSessionId: string | null;
  // The revision shown is older than the newest one.
  isSnapshot: boolean;
  laterFacts: number;
  history: WorldPageRevisionSummary[];
  // The session revisions with hand edits applied through Ask Libby, and
  // their undos, in the order they happened. Edits on pages since merged into
  // this one are included.
  timeline: WorldPageHistoryItem<WorldPageRevisionSummary>[];
  related: WorldPageLink[];
  carries: WorldPageLink[];
  moments: (WorldMoment & { sessionId: string; sessionTitle: string | null })[];
  // Sessions whose recap names the page, newest first.
  mentions: WorldPageMention[];
  // Sessions after the requested one whose recap names the page.
  laterMentions: number;
}

export interface WorldPageMention {
  sessionId: string;
  sessionTitle: string | null;
  sentences: MentionSentence[];
}

// A timestamp column read by a raw query, which the driver leaves as text.
// Drizzle reads these columns as UTC, and so does this.
function utcTimestamp(value: string): Date {
  return new Date(`${value}+0000`);
}

// A page as it stood after the session it is viewed as of, or as it stands
// now without one. `world` is the campaign's world as of the same session, for
// callers that already loaded it or started loading it.
export async function getWorldPage(
  campaignId: string,
  slug: string,
  asOf: { id: string; startedAt: Date } | null,
  knownWorld?: WorldPageSummary[] | Promise<WorldPageSummary[]>,
): Promise<WorldPageDetail | null> {
  const thisPage = and(eq(worldPages.campaignId, campaignId), eq(worldPages.slug, slug));
  const boundConditions = [thisPage];
  if (asOf) boundConditions.push(lte(sessions.startedAt, sessionStartedAt(asOf.id)));
  // Dates read back from started_at all keep milliseconds only, so they
  // compare with one another in memory.
  const bound = asOf?.startedAt ?? null;
  // Sessions whose recap the linking model found mentioning this page, from
  // links still matching the recap as it reads now.
  const readMentions = () =>
    db
      .select({
        sessionId: worldRecapLinks.sessionId,
        sessionTitle: sessions.title,
        startedAt: sessions.startedAt,
        sentence: worldRecapLinks.sentence,
      })
      .from(worldRecapLinks)
      .innerJoin(worldPages, eq(worldRecapLinks.pageId, worldPages.id))
      .innerJoin(sessions, eq(worldRecapLinks.sessionId, sessions.id))
      .innerJoin(worldRecapLinkRuns, eq(worldRecapLinkRuns.sessionId, sessions.id))
      .where(
        and(
          thisPage,
          isNotNull(worldRecapLinks.sentence),
          eq(worldRecapLinkRuns.recapHash, sql`md5(${sessions.recapSections}::text)`),
        ),
      )
      .orderBy(desc(sessions.startedAt), asc(worldRecapLinks.position));
  // Hand edits that touched this page or a page since merged into it, by
  // whom, and whether they were undone. A merged page's row is gone, so it is
  // found from the merge records: each slug that now leads here names the page
  // that a merge still standing removed under that slug. Its name is the one it
  // had then, from the merge's snapshot.
  const readEdits = async (): Promise<WorldPageEditRow[]> => {
    const rows = await db.execute<{
      edit_id: string;
      created_at: string;
      applied_by: string | null;
      undone_at: string | null;
      undone_by: string | null;
      remembered: boolean;
      record: WorldEditPageRecord;
      merged_away: WorldPageMergedAway | null;
    }>(sql`
      with page as (
        select id from ${worldPages} where campaign_id = ${campaignId} and slug = ${slug}
      ),
      merged as (
        select
          r.value ->> 'pageId' as page_id,
          jsonb_build_object(
            'name', coalesce((
              select rev.value -> 'content' ->> 'name'
              from jsonb_array_elements(e.snapshot -> 'revisions') rev
              join ${sessions} s on s.id = rev.value ->> 'sessionId'
              where rev.value ->> 'pageId' = r.value ->> 'pageId'
              order by s.started_at desc
              limit 1
            ), p.value ->> 'slug'),
            'mergedInto', r.value ->> 'mergedInto',
            'editId', e.id
          ) as merged_away
        from ${worldEdits} e
        cross join lateral jsonb_array_elements(e.pages) r
        join lateral jsonb_array_elements(e.snapshot -> 'pages') p
          on p.value ->> 'id' = r.value ->> 'pageId'
        where e.campaign_id = ${campaignId}
          and e.undone_at is null
          and r.value ->> 'change' = 'removed'
          and r.value ->> 'mergedInto' is not null
          and p.value ->> 'slug' in (
            select d.slug from ${worldPageRedirects} d
            join page on d.page_id = page.id
            where d.campaign_id = ${campaignId}
          )
      )
      select
        e.id as edit_id,
        e.created_at,
        applier.username as applied_by,
        e.undone_at,
        undoer.username as undone_by,
        exists (select 1 from ${worldCorrections} c where c.edit_id = e.id) as remembered,
        r.value as record,
        merged.merged_away
      from ${worldEdits} e
      cross join lateral jsonb_array_elements(e.pages) r
      left join merged on merged.page_id = r.value ->> 'pageId'
      left join ${users} applier on applier.id = e.user_id
      left join ${users} undoer on undoer.id = e.undone_by_user_id
      where e.campaign_id = ${campaignId}
        and (r.value ->> 'pageId' = (select id::text from page) or merged.page_id is not null)
      order by e.created_at`);
    return rows.map((row) => ({
      editId: row.edit_id,
      createdAt: utcTimestamp(row.created_at),
      appliedBy: row.applied_by,
      undoneAt: row.undone_at ? utcTimestamp(row.undone_at) : null,
      undoneBy: row.undone_by,
      remembered: row.remembered,
      record: row.record,
      mergedAway: row.merged_away,
    }));
  };
  // Everything is read at once.
  const [[page], revisions, [shown], moments, world, mentionRows, editRows] = await Promise.all([
    db.select().from(worldPages).where(thisPage).limit(1),
    // Every revision is listed in the history, but only the one shown is
    // read in full; the rest are summarized by Postgres.
    db
      .select({
        sessionId: worldPageRevisions.sessionId,
        sessionTitle: sessions.title,
        startedAt: sessions.startedAt,
        // When the session's world update wrote the page, which can be long
        // after the session started. Sessions from before world updates were
        // recorded fall back to when they started.
        writtenAt: sql<Date>`coalesce(${worldUpdates.updatedAt}, ${sessions.startedAt})`.mapWith(
          worldUpdates.updatedAt,
        ),
        factIds: sql<
          number[]
        >`jsonb_path_query_array(${worldPageRevisions.content}, '$.facts[*].id')`,
        factsSuperseded: sql<number>`jsonb_array_length(jsonb_path_query_array(
            ${worldPageRevisions.content},
            '$.facts[*] ? (@.supersededIn == $session)',
            jsonb_build_object('session', ${worldPageRevisions.sessionId})
          ))`,
      })
      .from(worldPageRevisions)
      .innerJoin(worldPages, eq(worldPageRevisions.pageId, worldPages.id))
      .innerJoin(sessions, eq(worldPageRevisions.sessionId, sessions.id))
      .leftJoin(
        worldUpdates,
        and(
          eq(worldUpdates.sessionId, worldPageRevisions.sessionId),
          eq(worldUpdates.status, "done"),
        ),
      )
      .where(thisPage)
      .orderBy(asc(sessions.startedAt)),
    // The revision shown: the newest one inside the bound.
    db
      .select({ sessionId: worldPageRevisions.sessionId, content: worldPageRevisions.content })
      .from(worldPageRevisions)
      .innerJoin(worldPages, eq(worldPageRevisions.pageId, worldPages.id))
      .innerJoin(sessions, eq(worldPageRevisions.sessionId, sessions.id))
      .where(and(...boundConditions))
      .orderBy(desc(sessions.startedAt))
      .limit(1),
    db
      .select({
        sessionId: worldPageMoments.sessionId,
        sessionTitle: sessions.title,
        moment: worldPageMoments.moment,
      })
      .from(worldPageMoments)
      .innerJoin(worldPages, eq(worldPageMoments.pageId, worldPages.id))
      .innerJoin(sessions, eq(worldPageMoments.sessionId, sessions.id))
      .where(and(...boundConditions))
      .orderBy(desc(sessions.startedAt), asc(worldPageMoments.position)),
    knownWorld ?? getWorldSummary(campaignId, asOf ? { throughSession: asOf.id } : {}),
    readMentions(),
    readEdits(),
  ]);
  if (!page) return null;
  const visible = bound ? revisions.filter((revision) => revision.startedAt <= bound) : revisions;
  const shownRevision = visible.at(-1) ?? null;
  const newest = revisions.at(-1) ?? null;

  const history = revisions.map((revision, index) => {
    const previousIds = new Set(index > 0 ? revisions[index - 1].factIds : []);
    return {
      sessionId: revision.sessionId,
      sessionTitle: revision.sessionTitle,
      startedAt: revision.startedAt,
      writtenAt: revision.writtenAt,
      factsAdded: revision.factIds.filter((id) => !previousIds.has(id)).length,
      factsSuperseded: revision.factsSuperseded,
      created: index === 0,
    };
  });

  const shownIds = new Set(shownRevision?.factIds);
  const isSnapshot = Boolean(shownRevision && newest && shownRevision !== newest);
  const laterFacts = isSnapshot
    ? (newest?.factIds.filter((id) => !shownIds.has(id)).length ?? 0)
    : 0;

  const related = new Map<string, WorldPageLink>();
  if (shown) {
    for (const target of world) {
      if (target.slug === page.slug) continue;
      if (shown.content.related.includes(target.slug) || target.content.related.includes(slug)) {
        related.set(target.slug, toLink(target));
      }
    }
  }
  const names = new Set(shown ? pageNames(shown.content).map(nameKey) : []);
  const carries = (PERSON_KINDS as readonly string[]).includes(page.kind)
    ? world
        .filter(
          (target) =>
            target.kind === "item" &&
            target.content.holder &&
            names.has(nameKey(target.content.holder)),
        )
        .map(toLink)
    : [];

  const mentions: WorldPageMention[] = [];
  const later = new Set<string>();
  // A page viewed as of a session before it existed lists no mentions.
  for (const row of shown ? mentionRows : []) {
    if (!row.sentence) continue;
    if (bound && row.startedAt > bound) {
      later.add(row.sessionId);
      continue;
    }
    const mention = mentions.at(-1);
    if (mention?.sessionId === row.sessionId) {
      // Two links in one sentence quote it once.
      if (!mention.sentences.some((s) => JSON.stringify(s) === JSON.stringify(row.sentence))) {
        mention.sentences.push(row.sentence);
      }
    } else {
      mentions.push({
        sessionId: row.sessionId,
        sessionTitle: row.sessionTitle,
        sentences: [row.sentence],
      });
    }
  }
  const laterMentions = later.size;

  return {
    id: page.id,
    slug: page.slug,
    kind: page.kind,
    avatarId: page.avatarId,
    memberUserId: page.memberUserId,
    createdInSessionId: page.createdInSessionId,
    content: shown?.content ?? null,
    revisionSessionId: shown?.sessionId ?? null,
    isSnapshot,
    laterFacts,
    history,
    timeline: worldPageTimeline(history, worldPageEditEntries(editRows)),
    related: [...related.values()].toSorted((a, b) => a.name.localeCompare(b.name)),
    carries,
    moments: moments.map((row) => ({
      ...row.moment,
      sessionId: row.sessionId,
      sessionTitle: row.sessionTitle,
    })),
    mentions,
    laterMentions,
  };
}

export interface WorldPageChange extends WorldPageDiff {
  slug: string;
  kind: WorldPageKind;
  avatarId: string | null;
  created: boolean;
}

export interface SessionWorldChanges {
  status: WorldUpdateStatus | null;
  report: WorldUpdateReport | null;
  pages: WorldPageChange[];
  // The world doesn't have this session and never will, since a later one has
  // been applied: its update failed, it was skipped without the notes it has
  // now (a voice was brought back since), or the world went past it (it was
  // finished late, or still isn't finished).
  tooLate: boolean;
  // It has notes (a ledger) now.
  hasNotes: boolean;
}

// How many pages a session's world update wrote, for the tab label.
export async function countSessionWorldChanges(sessionId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(worldPageRevisions)
    .where(eq(worldPageRevisions.sessionId, sessionId));
  return row?.count ?? 0;
}

// What one session's world update wrote, with each page's previous revision so
// the session page can show the difference.
// Compares each page a session's update wrote with its previous revision.
// Only for updates recorded before their changes were kept with them.
async function computeSessionWorldChanges(sessionId: string): Promise<StoredWorldPageChange[]> {
  const revisions = await db
    .select({
      pageId: worldPages.id,
      createdInSessionId: worldPages.createdInSessionId,
      content: worldPageRevisions.content,
      startedAt: sessions.startedAt,
    })
    .from(worldPageRevisions)
    .innerJoin(worldPages, eq(worldPageRevisions.pageId, worldPages.id))
    .innerJoin(sessions, eq(worldPageRevisions.sessionId, sessions.id))
    .where(eq(worldPageRevisions.sessionId, sessionId));

  const startedAt = revisions[0]?.startedAt;
  const previous = startedAt
    ? await db
        .selectDistinctOn([worldPageRevisions.pageId], {
          pageId: worldPageRevisions.pageId,
          content: worldPageRevisions.content,
        })
        .from(worldPageRevisions)
        .innerJoin(sessions, eq(worldPageRevisions.sessionId, sessions.id))
        .where(
          and(
            inArray(
              worldPageRevisions.pageId,
              revisions.map((revision) => revision.pageId),
            ),
            lt(sessions.startedAt, startedAt),
          ),
        )
        .orderBy(worldPageRevisions.pageId, desc(sessions.startedAt))
    : [];
  const previousByPage = new Map(previous.map((row) => [row.pageId, row.content]));
  return revisions.map((revision) => ({
    pageId: revision.pageId,
    created: revision.createdInSessionId === sessionId,
    ...diffWorldPage(sessionId, revision.content, previousByPage.get(revision.pageId) ?? null),
  }));
}

export async function getSessionWorldChanges(sessionId: string): Promise<SessionWorldChanges> {
  // The pages a session changed are the ones it wrote a revision for, so they
  // are read alongside the update instead of after it.
  const [[update], pageRows] = await Promise.all([
    db
      .select({
        status: worldUpdates.status,
        report: worldUpdates.report,
        changes: worldUpdates.changes,
        tooLate: sql<boolean>`(${worldUpdates.status} is not distinct from 'failed'
          or ${worldUpdates.status} is null
          or (${worldUpdates.status} = 'skipped' and ${currentArtifact("session_ledger")}))
          and ${laterSessionApplied}`,
        hasNotes: currentArtifact("session_ledger"),
      })
      .from(sessions)
      .leftJoin(worldUpdates, eq(worldUpdates.sessionId, sessions.id))
      .where(eq(sessions.id, sessionId))
      .limit(1),
    db
      .select({
        id: worldPages.id,
        slug: worldPages.slug,
        kind: worldPages.kind,
        avatarId: worldPages.avatarId,
      })
      .from(worldPages)
      .where(
        inArray(
          worldPages.id,
          db
            .select({ id: worldPageRevisions.pageId })
            .from(worldPageRevisions)
            .where(eq(worldPageRevisions.sessionId, sessionId)),
        ),
      ),
  ]);
  if (!update?.status) {
    return {
      status: null,
      report: null,
      pages: [],
      tooLate: update?.tooLate ?? false,
      hasNotes: update?.hasNotes ?? false,
    };
  }

  let changes = update.changes;
  if (!changes && update.status === "done") {
    changes = await computeSessionWorldChanges(sessionId);
    await db
      .update(worldUpdates)
      .set({ changes })
      .where(and(eq(worldUpdates.sessionId, sessionId), isNull(worldUpdates.changes)));
  }
  const pagesById = new Map(pageRows.map((row) => [row.id, row]));
  const pages = (changes ?? []).flatMap(({ pageId, ...change }): WorldPageChange[] => {
    const page = pagesById.get(pageId);
    return page ? [{ ...change, slug: page.slug, kind: page.kind, avatarId: page.avatarId }] : [];
  });

  return {
    status: update.status,
    report: update.report,
    tooLate: update.tooLate,
    hasNotes: update.hasNotes,
    pages: pages.toSorted(
      (a, b) => Number(b.created) - Number(a.created) || a.name.localeCompare(b.name),
    ),
  };
}

// Old slugs of pages merged away or renamed, and the page each leads to now.
export function worldRedirects(
  campaignId: string,
  queryable: Queryable = db,
): Promise<{ slug: string; pageId: string }[]> {
  return queryable
    .select({ slug: worldPageRedirects.slug, pageId: worldPageRedirects.pageId })
    .from(worldPageRedirects)
    .where(eq(worldPageRedirects.campaignId, campaignId));
}

// Slugs of pages merged away or renamed, which new pages never take so old
// links keep leading to the page they meant.
export async function worldRedirectSlugs(
  campaignId: string,
  queryable: Queryable = db,
): Promise<string[]> {
  const rows = await queryable
    .select({ slug: worldPageRedirects.slug })
    .from(worldPageRedirects)
    .where(eq(worldPageRedirects.campaignId, campaignId));
  return rows.map((row) => row.slug);
}

// The current slug of the page an old slug, of a page merged away or renamed,
// now leads to.
export async function findWorldRedirect(campaignId: string, slug: string): Promise<string | null> {
  const [row] = await db
    .select({ slug: worldPages.slug })
    .from(worldPageRedirects)
    .innerJoin(worldPages, eq(worldPageRedirects.pageId, worldPages.id))
    .where(and(eq(worldPageRedirects.campaignId, campaignId), eq(worldPageRedirects.slug, slug)))
    .limit(1);
  return row?.slug ?? null;
}

export async function getWorldPageRef(
  campaignId: string,
  slug: string,
): Promise<{ id: string; avatarId: string | null } | null> {
  const [page] = await db
    .select({ id: worldPages.id, avatarId: worldPages.avatarId })
    .from(worldPages)
    .where(and(eq(worldPages.campaignId, campaignId), eq(worldPages.slug, slug)))
    .limit(1);
  return page ?? null;
}

export interface WorldAvatarObject {
  bucket: string;
  objectKey: string;
  contentType: string;
  byteSize: number;
  sha256: string;
}

// Records an uploaded avatar and shows it on the page. Earlier avatars stay
// in storage and in this table.
export async function setWorldPageAvatar(
  pageId: string,
  object: WorldAvatarObject,
  uploadedByUserId: string,
): Promise<string> {
  return db.transaction(async (tx) => {
    const [avatar] = await tx
      .insert(worldPageAvatars)
      .values({ pageId, ...object, uploadedByUserId })
      .returning({ id: worldPageAvatars.id });
    await tx
      .update(worldPages)
      .set({ avatarId: avatar.id, updatedAt: new Date() })
      .where(eq(worldPages.id, pageId));
    return avatar.id;
  });
}

export async function clearWorldPageAvatar(pageId: string): Promise<void> {
  await db
    .update(worldPages)
    .set({ avatarId: null, updatedAt: new Date() })
    .where(eq(worldPages.id, pageId));
}

export async function getWorldAvatar(
  campaignId: string,
  avatarId: string,
): Promise<WorldAvatarObject | null> {
  const [avatar] = await db
    .select({
      bucket: worldPageAvatars.bucket,
      objectKey: worldPageAvatars.objectKey,
      contentType: worldPageAvatars.contentType,
      byteSize: worldPageAvatars.byteSize,
      sha256: worldPageAvatars.sha256,
    })
    .from(worldPageAvatars)
    .where(
      and(
        eq(worldPageAvatars.id, avatarId),
        exists(
          db
            .select({ id: worldPages.id })
            .from(worldPages)
            .where(
              and(
                eq(worldPages.id, worldPageAvatars.pageId),
                eq(worldPages.campaignId, campaignId),
              ),
            ),
        ),
      ),
    )
    .limit(1);
  return avatar ?? null;
}

// Moves other names that turned out to be references, on every revision of
// each page, for names stored before pages had references. Returns how many
// revisions changed.
export async function moveAliasesToReferences(
  campaignId: string,
  bySlug: Map<string, string[]>,
): Promise<number> {
  if (bySlug.size === 0) return 0;
  return db.transaction(async (tx) => {
    await lockWorld(tx, campaignId);
    const revisions = await tx
      .select({
        id: worldPageRevisions.id,
        slug: worldPages.slug,
        content: worldPageRevisions.content,
      })
      .from(worldPageRevisions)
      .innerJoin(worldPages, eq(worldPageRevisions.pageId, worldPages.id))
      .where(
        and(eq(worldPages.campaignId, campaignId), inArray(worldPages.slug, [...bySlug.keys()])),
      );
    let changed = 0;
    for (const revision of revisions) {
      const keys = new Set((bySlug.get(revision.slug) ?? []).map(nameKey));
      const moving = revision.content.aliases.filter((alias) => keys.has(nameKey(alias)));
      if (!moving.length) continue;
      const content = structuredClone(revision.content);
      addPageNames(content, [], moving);
      await tx
        .update(worldPageRevisions)
        .set({ content })
        .where(eq(worldPageRevisions.id, revision.id));
      changed += 1;
    }
    return changed;
  });
}
