import { and, eq, notInArray, sql } from "drizzle-orm";
import type { DatabaseTransaction } from "./client.ts";
import { JOB_QUEUES, enqueueJob } from "./jobs.ts";
import { failureNoticeJobId } from "./processing-state.ts";
import { processingRuns, sessions } from "./schema.ts";

// Whether a session's newest run failed: a regeneration of a finished session
// that Libby couldn't finish. The session stays done with its old results, and
// the recap backfill and the world chain pass over it rather than ask for its
// recap again. For a query on `sessions`; the outer session id is qualified
// by hand, since drizzle leaves table names off columns in a select list.
export function newestRunFailed() {
  return sql<boolean>`(
    select ${processingRuns.status} from ${processingRuns}
    where ${processingRuns.sessionId} = ${sessions}.${sql.identifier(sessions.id.name)}
    order by ${processingRuns.createdAt} desc
    limit 1
  ) is not distinct from 'failed'`;
}

// Marks a run failed and, when /start asked for a notification, queues one job
// that tells the channel the recap could not be made. The update only matches
// a run that has not finished, so a retried or redelivered failure changes
// nothing and queues nothing; the notice job's id is fixed per run as well.
// Only the recording run posts one. A regeneration, re-transcription or retry
// carries the channel only to post its recap link when it succeeds; when it
// fails too, its notification is dropped here and the channel hears nothing.
// Callers start the job queue before opening the transaction.
//
// Only a session that never finished becomes failed. When an earlier run of
// the session finished, its recap, title and artifacts are still current (a
// run publishes only when it completes), so a failed regeneration, re-
// transcription or retry leaves the session done: it stays in the next
// session's previous notes, the world chain and the backfill. The failed run
// keeps its status and error.
export async function failRun(
  tx: DatabaseTransaction,
  runId: string,
  message: string,
): Promise<boolean> {
  const [run] = await tx
    .update(processingRuns)
    .set({
      status: "failed",
      // An UPDATE reads the row as it was, so this keeps the step that failed.
      failedStep: sql`${processingRuns.status}`,
      error: message,
      waitingFor: null,
      waitingSince: null,
      waitingReasonSince: null,
      billingWaitingSince: null,
      updatedAt: new Date(),
      finishedAt: new Date(),
      notificationStatus: sql`case when ${processingRuns.kind} = 'recording' then ${processingRuns.notificationStatus} end`,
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
    .set({
      status: sql`case when exists (
        select 1 from ${processingRuns}
        where ${processingRuns.sessionId} = ${run.sessionId} and ${processingRuns.status} = 'done'
      ) then 'done' else 'failed' end`,
      activeRunId: null,
    })
    .where(and(eq(sessions.id, run.sessionId), eq(sessions.activeRunId, runId)));
  if (run.notificationChannelId && run.notificationStatus === "pending") {
    await enqueueJob(tx, JOB_QUEUES.advanceProcessingRun, { runId }, failureNoticeJobId(runId));
  }
  return true;
}
