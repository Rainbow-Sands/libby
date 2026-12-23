import { and, eq, isNotNull, ne, notExists, notInArray, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { STORAGE_WAIT_REASON, type HoldReason, type ProcessingRunStatus } from "./domain.ts";
import { processingRuns, sessionSegments, worldUpdates } from "./schema.ts";

// "began" when this call started the wait, "continued" when the run was
// already waiting, null when the run has finished and does not wait.
export type WaitResult = "began" | "continued" | null;

// Records that an unfinished run is held (HOLD_REASONS), keeping when it started waiting and the provider's details in
// `error`. `waiting_since` stays put across reasons, so the worker's upper
// bound on a hold (heldTooLong) still fires for work that moves between
// reasons (a 503 during a model swap, then 429s); `waiting_reason_since`
// restarts with each new reason, for the admin failures page. With `onlyAt`,
// only a run still at that stage waits.
//
// The wait begins when the run was not held just before: its first hold, or
// a hold after an ordinary failure ended the last one
// (interruptProcessingRunWait, recordProcessingRunError). Such a hold keeps
// the first hold's time (the give-up clock) but is a new wait, so the worker
// logs it again, once, and its reason's time starts anew. The old reason is
// read from the row this statement locks, so of many clips waiting at once
// only the first reports it: the others wait for its lock and then find the
// run held.
export async function markProcessingRunWaiting(
  tx: DatabaseTransaction | typeof db,
  runId: string,
  reason: HoldReason,
  message: string,
  onlyAt?: ProcessingRunStatus,
): Promise<WaitResult> {
  const now = new Date();
  const r = processingRuns;
  const [row] = await tx.execute<{ began: boolean }>(sql`
    update ${r} set
      "waiting_for" = ${reason},
      "waiting_since" = coalesce(${r.waitingSince}, ${sql.param(now, r.waitingSince)}),
      "waiting_reason_since" = case
        when held_before.waiting_for is not distinct from ${reason}
          then coalesce(${r.waitingReasonSince}, ${sql.param(now, r.waitingReasonSince)})
        else ${sql.param(now, r.waitingReasonSince)}
      end,
      "error" = ${message},
      "updated_at" = ${sql.param(now, r.updatedAt)}
    from (
      select ${r.id} as id, ${r.waitingFor} as waiting_for from ${r}
      where ${r.id} = ${runId}
      for update
    ) held_before
    where ${r.id} = held_before.id
      and ${onlyAt ? sql`${r.status} = ${onlyAt}` : sql`${r.status} not in ('done', 'failed')`}
    returning held_before.waiting_for is null as began
  `);
  if (!row) return null;
  return row.began ? "began" : "continued";
}

// Since when the run is held for the storage without a break, and whether it is
// still recording: such a run never gives up. Null when it isn't held for it.
export async function getStorageHold(
  runId: string,
): Promise<{ since: Date; recording: boolean } | null> {
  const [run] = await db
    .select({ since: processingRuns.waitingReasonSince, status: processingRuns.status })
    .from(processingRuns)
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.waitingFor, STORAGE_WAIT_REASON)));
  return run?.since ? { since: run.since, recording: run.status === "recording" } : null;
}

// Whether nothing else waits for the storage beside this clip: no other clip of
// its run is unfinished, and no other session is held for it. Only then is it one
// bad file, which the session can do without. Several that fail at once are the
// storage's trouble, though it may answer otherwise.
export async function onlyClipHeldForStorage(runId: string, segmentId: string): Promise<boolean> {
  const [row] = await db.execute<{ alone: boolean }>(sql`
    select not exists (
      select 1 from ${sessionSegments}
      where ${sessionSegments.transcriptionRunId} = ${runId}
        and ${sessionSegments.segmentId} <> ${segmentId}
        and ${sessionSegments.transcriptionStatus} in ('pending', 'processing')
    ) and not exists (
      select 1 from ${processingRuns}
      where ${processingRuns.id} <> ${runId} and ${processingRuns.waitingFor} = ${STORAGE_WAIT_REASON}
        and ${processingRuns.status} not in ('done', 'failed')
    ) and not exists (
      select 1 from ${worldUpdates}
      where ${worldUpdates.waitingFor} = ${STORAGE_WAIT_REASON} and ${worldUpdates.status} = 'pending'
    ) as alone
  `);
  return row!.alone;
}

// The storage gave or took what the run waited for, or nothing of the run waits
// for it any more, so the hold's time goes too: a later one gets all of its own.
// Leaves a hold for anything else alone, and the time of one from before this.
export async function endStorageHold(
  runId: string,
  tx: DatabaseTransaction | typeof db = db,
): Promise<void> {
  await tx
    .update(processingRuns)
    .set({
      waitingFor: null,
      waitingSince: sql`nullif(${processingRuns.waitingSince}, ${processingRuns.waitingReasonSince})`,
      waitingReasonSince: null,
      error: null,
      updatedAt: new Date(),
    })
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.waitingFor, STORAGE_WAIT_REASON)));
}

// The run got past what it was waiting for: a clip transcribed, or a stage
// completed with the model it was missing. The hold is over, so its time
// goes too, and a later hold starts the give-up clock again. A run whose
// reason an ordinary failure cleared (interruptProcessingRunWait) still has
// its time, so it is matched on waiting_since, which every wait sets.
export async function clearProcessingRunWait(runId: string): Promise<void> {
  await db
    .update(processingRuns)
    .set({
      waitingFor: null,
      waitingSince: null,
      waitingReasonSince: null,
      error: null,
      updatedAt: new Date(),
    })
    .where(and(eq(processingRuns.id, runId), isNotNull(processingRuns.waitingSince)));
}

// Held work met an ordinary failure instead (a 500, a lone 429, a slow answer
// past its holds, a request the server refused): it is no longer held but
// spending its attempts, so the run stops saying it waits, and shows that
// error instead. The hold's time stays: the work has not got past the
// trouble, so if it is held again the give-up clock (the worker's heldTooLong)
// goes on from the first hold rather than starting over. It goes once the
// work gets past (clearProcessingRunWait) or the run ends.
//
// For a clip (`segmentId`), the run stays held while another of its clips is
// still held: waiting again under a delayed job (pending, with the hold's
// message, as waitSegmentTranscription leaves it; the two must stay in step).
// The last held clip to fail in an ordinary way ends the wait.
export async function interruptProcessingRunWait(
  runId: string,
  message: string,
  segmentId?: string,
): Promise<void> {
  await db
    .update(processingRuns)
    .set({ waitingFor: null, waitingReasonSince: null, error: message, updatedAt: new Date() })
    .where(
      and(
        eq(processingRuns.id, runId),
        isNotNull(processingRuns.waitingFor),
        notInArray(processingRuns.status, ["done", "failed"]),
        segmentId === undefined
          ? undefined
          : notExists(
              db
                .select({ one: sql`1` })
                .from(sessionSegments)
                .where(
                  and(
                    eq(sessionSegments.transcriptionRunId, runId),
                    ne(sessionSegments.segmentId, segmentId),
                    eq(sessionSegments.transcriptionStatus, "pending"),
                    isNotNull(sessionSegments.error),
                  ),
                ),
            ),
      ),
    );
}
