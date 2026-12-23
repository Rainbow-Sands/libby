import { and, eq, sql } from "drizzle-orm";
import type { DatabaseTransaction } from "./client.ts";
import type { WorldUpdateStatus } from "./domain.ts";
import { enqueueWorldUpdate } from "./jobs.ts";
import { processingRuns, sessionArtifacts, sessions, worldUpdates } from "./schema.ts";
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

// Runs `fail`, which ends a run that can't finish, and puts its session back
// in the chain when the world skipped it and its notes can be used again: a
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
  const [skipped] = await tx
    .select({ sessionId: worldUpdates.sessionId, campaignId: worldUpdates.campaignId })
    .from(worldUpdates)
    .where(and(eq(worldUpdates.sessionId, run.sessionId), eq(worldUpdates.status, "skipped")));
  if (skipped) await lockWorld(tx, skipped.campaignId);
  const result = await fail();
  if (skipped) await rejoinWorld(tx, skipped.sessionId, skipped.campaignId);
  return result;
}
