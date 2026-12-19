import { and, eq, isNotNull, notInArray, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import type { AiWaitReason, ProcessingRunStatus } from "./domain.ts";
import { processingRuns } from "./schema.ts";

// "began" when this call started the wait, "continued" when the run was
// already waiting, null when the run has finished and does not wait.
export type WaitResult = "began" | "continued" | null;

// Records that an unfinished run is paused until an admin fixes the AI
// settings, keeping when it started waiting and the provider's details in
// `error`. Whether this call began the wait is read from the same statement,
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
      waitingSince: sql`coalesce(${processingRuns.waitingSince}, ${sql.param(now, processingRuns.waitingSince)})`,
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
// completed with the model it was missing.
export async function clearProcessingRunWait(runId: string): Promise<void> {
  await db
    .update(processingRuns)
    .set({ waitingFor: null, waitingSince: null, error: null, updatedAt: new Date() })
    .where(and(eq(processingRuns.id, runId), isNotNull(processingRuns.waitingFor)));
}
