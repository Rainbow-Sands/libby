import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { utcClockTimestamp } from "./clock.ts";
import type { WorldUpdateStatus } from "./domain.ts";
import { enqueueWorldUpdate } from "./jobs.ts";
import { processingRuns, sessionArtifacts, sessions, worldUpdates } from "./schema.ts";
import { withoutLinesSql } from "./silent-transcript.ts";
import { notesHoldLeftOutSql } from "./speaker-naming.ts";
import { worldUpdateRetry, type WorldUpdateRetry } from "./world-chain-sql.ts";

// Putting a session's world update back in its campaign's chain, under the
// world lock. It lives apart from world-store.ts so that a run that ends can
// do it (transcription.ts) without an import cycle.

// World updates and hand edits both rewrite pages from what they read, so a
// campaign's world is changed by one of them at a time.
export async function lockWorld(tx: DatabaseTransaction, campaignId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`world:${campaignId}`}))`);
}

export type RetryWorldUpdateResult =
  | { kind: "queued"; campaignId: string }
  | { kind: "not-failed" }
  | { kind: Exclude<WorldUpdateRetry, "available"> };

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
// with no run that writes new ones. Does nothing for a session the world has,
// or one without notes. The caller holds the world lock.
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
        sql`exists (
          select 1 from ${sessionArtifacts}
          where ${sessionArtifacts.sessionId} = ${sessions.id}
            and ${sessionArtifacts.isCurrent} and ${sessionArtifacts.kind} = 'session_ledger'
        )`,
        sql`not ${notesHoldLeftOutSql()}`,
      ),
    );
  if (session) await requeueWorldUpdate(tx, sessionId, campaignId, ["skipped"]);
}

// Takes the session's notes (those `which` holds for) out of use. They are
// never deleted, only no longer current.
export async function putAwayNotes(
  tx: DatabaseTransaction,
  sessionId: string,
  which?: SQL,
): Promise<boolean> {
  const put = await tx
    .update(sessionArtifacts)
    .set({ isCurrent: false })
    .where(
      and(
        eq(sessionArtifacts.sessionId, sessionId),
        eq(sessionArtifacts.isCurrent, true),
        inArray(sessionArtifacts.kind, ["session_ledger", "detailed_record"]),
        which,
      ),
    )
    .returning({ id: sessionArtifacts.id });
  return put.length > 0;
}

// Settles a failed world update of a session whose notes were all put away as
// the chain would: there is nothing for an admin to run again. Returns whether
// it did. The caller holds the session's row.
export async function skipWithoutNotes(
  tx: DatabaseTransaction,
  sessionId: string,
): Promise<boolean> {
  const skipped = await tx
    .update(worldUpdates)
    .set({
      status: "skipped",
      error: null,
      waitingFor: null,
      waitingSince: null,
      waitingReasonSince: null,
      updatedAt: utcClockTimestamp(),
    })
    .where(
      and(
        eq(worldUpdates.sessionId, sessionId),
        eq(worldUpdates.status, "failed"),
        sql`(
          select not bool_or("notes"."is_current") from "session_artifacts" "notes"
          where "notes"."session_id" = ${sessionId} and "notes"."kind" = 'session_ledger'
        )`,
      ),
    )
    .returning({ sessionId: worldUpdates.sessionId });
  return skipped.length > 0;
}

const withheldWithoutLines = () =>
  sql<boolean>`(${sessions.status} = 'done' and ${sessions.activeRunId} is null
    and ${withoutLinesSql()} and ${notesHoldLeftOutSql()})`;

// Puts away the notes of a finished session without lines once they may hold
// what a voice left out since said. A rewrite would write no others, so this
// never waits for one, which could fail. While a run is going it is left to
// its end. Returns whether it did. The caller holds the world lock, or the session has
// no failed world update.
export async function putAwayNotesWithoutLines(
  tx: DatabaseTransaction,
  sessionId: string,
): Promise<boolean> {
  const [session] = await tx
    .select({ withheld: withheldWithoutLines() })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (!session?.withheld || !(await putAwayNotes(tx, sessionId))) return false;
  await skipWithoutNotes(tx, sessionId);
  return true;
}

// The same for sessions left like that by a version of Libby that needed a
// rewrite for it, which failed. Run at the worker's startup.
export async function putAwayNotesLeftBehind(): Promise<number> {
  const left = await db
    .select({ id: sessions.id, campaignId: sessions.campaignId })
    .from(sessions)
    .where(and(eq(sessions.source, "room"), withheldWithoutLines()));
  let done = 0;
  // One at a time, and hardly ever any: each holds its world's lock.
  for (const { id, campaignId } of left) {
    const put = await db.transaction(async (tx) => {
      // The locks saveSpeakerAssignments takes, in its order.
      await lockWorld(tx, campaignId);
      await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, id)).for("update");
      return putAwayNotesWithoutLines(tx, id);
    });
    if (put) done++;
  }
  return done;
}

// Runs `fail`, which ends a run that can't finish, and settles what the names
// saved meanwhile did to the notes it leaves. They are put away when they are
// withheld and there are no lines to write others from. And the session is put
// back in the chain when the world skipped it and they can be used again: a
// voice was brought back under another name, which this run couldn't write.
// The world lock comes between the run and its session, as in publishRun.
export async function rejoinWorldAfter<T>(
  tx: DatabaseTransaction,
  runId: string,
  fail: () => Promise<T>,
): Promise<T> {
  const [run] = await tx
    .select({ sessionId: processingRuns.sessionId })
    .from(processingRuns)
    .where(eq(processingRuns.id, runId))
    .for("update");
  if (!run) return fail();
  const [settled] = await tx
    .select({ campaignId: worldUpdates.campaignId })
    .from(worldUpdates)
    .where(
      and(
        eq(worldUpdates.sessionId, run.sessionId),
        inArray(worldUpdates.status, ["skipped", "failed"]),
      ),
    );
  if (settled) await lockWorld(tx, settled.campaignId);
  const result = await fail();
  await putAwayNotesWithoutLines(tx, run.sessionId);
  if (settled) await rejoinWorld(tx, run.sessionId, settled.campaignId);
  return result;
}
