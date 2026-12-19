import { and, eq, isNotNull, ne, notExists, notInArray, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import type { AiWaitReason, ProcessingRunStatus } from "./domain.ts";
import { processingRuns, sessionSegments } from "./schema.ts";

// "began" when this call started the wait, "continued" when the run was
// already waiting, null when the run has finished and does not wait.
export type WaitResult = "began" | "continued" | null;

// Records that an unfinished run is paused until an admin fixes the AI
// settings, keeping when it started waiting for this reason and the
// provider's details in `error`. A new reason restarts `waiting_since`, so the
// admin failures page's "waiting since" and the worker's upper bound on a hold
// (heldTooLong) count from the hold as it is now, and the worker logs the new
// reason once. Whether this call began the wait is read from the same statement,
// so of many clips waiting at once only one reports it. With `onlyAt`, only a
// run still at that stage waits.
export async function markProcessingRunWaiting(
  tx: DatabaseTransaction | typeof db,
  runId: string,
  reason: AiWaitReason,
  message: string,
  onlyAt?: ProcessingRunStatus,
): Promise<WaitResult> {
  const now = new Date();
  const [row] = await tx
    .update(processingRuns)
    .set({
      waitingFor: reason,
      // Counted from the current reason: a wait that moves to another
      // reason (no model, then a busy provider) starts again.
      waitingSince: sql`case when ${processingRuns.waitingFor} is not distinct from ${sql.param(reason, processingRuns.waitingFor)} then coalesce(${processingRuns.waitingSince}, ${sql.param(now, processingRuns.waitingSince)}) else ${sql.param(now, processingRuns.waitingSince)} end`,
      error: message,
      updatedAt: now,
    })
    .where(
      and(
        eq(processingRuns.id, runId),
        onlyAt
          ? eq(processingRuns.status, onlyAt)
          : notInArray(processingRuns.status, ["done", "failed"]),
      ),
    )
    .returning({ since: processingRuns.waitingSince });
  if (!row) return null;
  return row.since?.getTime() === now.getTime() ? "began" : "continued";
}

// The run got past what it was waiting for: a clip transcribed, or a stage
// completed with the model it was missing. The hold is over, so its time
// goes too, and a later hold starts the give-up clock again. A run whose
// reason an ordinary failure cleared (interruptProcessingRunWait) still has
// its time, so it is matched on waiting_since, which every wait sets.
export async function clearProcessingRunWait(runId: string): Promise<void> {
  await db
    .update(processingRuns)
    .set({ waitingFor: null, waitingSince: null, error: null, updatedAt: new Date() })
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
    .set({ waitingFor: null, error: message, updatedAt: new Date() })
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
