import { and, eq, notInArray } from "drizzle-orm";
import type { DatabaseTransaction } from "./client.ts";
import { JOB_QUEUES, enqueueJob } from "./jobs.ts";
import { failureNoticeJobId } from "./processing-state.ts";
import { processingRuns, sessions } from "./schema.ts";

// Marks a run failed and, when /start asked for a notification, queues one job
// that tells the channel the recap could not be made. The update only matches
// a run that has not finished, so a retried or redelivered failure changes
// nothing and queues nothing; the notice job's id is fixed per run as well.
// Callers start the job queue before opening the transaction.
export async function failRun(
  tx: DatabaseTransaction,
  runId: string,
  message: string,
): Promise<boolean> {
  const [run] = await tx
    .update(processingRuns)
    .set({
      status: "failed",
      error: message,
      waitingFor: null,
      waitingSince: null,
      updatedAt: new Date(),
      finishedAt: new Date(),
    })
    .where(and(eq(processingRuns.id, runId), notInArray(processingRuns.status, ["done", "failed"])))
    .returning({
      sessionId: processingRuns.sessionId,
      notificationChannelId: processingRuns.notificationChannelId,
      notificationStatus: processingRuns.notificationStatus,
    });
  if (!run) return false;
  await tx
    .update(sessions)
    .set({ status: "failed", activeRunId: null })
    .where(and(eq(sessions.id, run.sessionId), eq(sessions.activeRunId, runId)));
  if (run.notificationChannelId && run.notificationStatus === "pending") {
    await enqueueJob(tx, JOB_QUEUES.advanceProcessingRun, { runId }, failureNoticeJobId(runId));
  }
  return true;
}
