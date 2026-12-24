import { and, eq, notInArray, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { JOB_QUEUES, enqueueJob } from "./jobs.ts";
import { failureNoticeJobId } from "./processing-state.ts";
import { NOTICE_DELAY_SECONDS } from "./run-notification.ts";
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

// How the error of a run begins whose audio was all older than AUDIO_KEEP_DAYS
// (sessionAudioExpired).
export const SESSION_AUDIO_EXPIRED = "Libby no longer has this session's audio";

// Marks a run failed and, when /start asked for a notification, queues one job
// that tells the channel the recap could not be made. The update only matches
// a run that has not finished, so a retried or redelivered failure changes
// nothing and queues nothing; the notice job's id is fixed per run as well.
// The recording run posts one. A regeneration, re-transcription or retry
// carries the channel only to post its recap link when it succeeds; when it
// fails too, its notification is dropped here and the channel hears nothing,
// unless the channel was only told that the recap waits for the audio
// (settleFailureNotice): then the first later run to fail posts the notice.
// Callers start the job queue before opening the transaction.
//
// Only a session that never finished becomes failed. When an earlier run of
// the session finished, its recap, title and artifacts are still current (a
// run publishes only when it completes), so a failed regeneration, re-
// transcription or retry leaves the session done: it stays in the next
// session's previous notes, the world chain and the backfill. The failed run
// keeps its status and error.
//
// Audio that expired gives no notice: Libby isn't looking into that. The channel
// had a reminder before, unless it couldn't be sent, and the page says it.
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
      keptAnswer: null,
      waitingFor: null,
      waitingSince: null,
      waitingReasonSince: null,
      billingWaitingSince: null,
      updatedAt: new Date(),
      finishedAt: new Date(),
      notificationStatus: sql`case when ${message.startsWith(SESSION_AUDIO_EXPIRED)} then null
        when ${processingRuns.kind} = 'recording' or (
        exists (
          select 1 from processing_runs first
          where first.session_id = ${processingRuns.sessionId} and first.kind = 'recording'
            and first.status = 'failed' and first.notification_channel_id is not null
            and first.notification_status is null
        ) and not exists (
          select 1 from processing_runs told
          where told.session_id = ${processingRuns.sessionId} and told.status = 'failed'
            and told.notification_status in ('pending', 'completed')
        )
      ) then ${processingRuns.notificationStatus} end`,
    })
    .where(and(eq(processingRuns.id, runId), notInArray(processingRuns.status, ["done", "failed"])))
    .returning({
      kind: processingRuns.kind,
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
    await enqueueJob(
      tx,
      JOB_QUEUES.advanceProcessingRun,
      { runId },
      failureNoticeJobId(runId),
      run.kind === "recording" ? NOTICE_DELAY_SECONDS : 0,
    );
  }
  return true;
}

// Takes back the failure notice of a session's recording, because the channel
// was told in the message about the stop. Call it only once that message was
// really updated, so a failure is never silent. "told" counts as the notice
// having been posted. "waiting" says only that the recap waits for the audio:
// the notice's empty status then lets a later run that fails post it (failRun).
// A notice posted already is left as it is.
export async function settleFailureNotice(
  sessionId: string,
  told: "told" | "waiting",
): Promise<void> {
  await db
    .update(processingRuns)
    .set({ notificationStatus: told === "told" ? "completed" : null })
    .where(
      and(
        eq(processingRuns.sessionId, sessionId),
        eq(processingRuns.kind, "recording"),
        eq(processingRuns.status, "failed"),
        eq(processingRuns.notificationStatus, "pending"),
      ),
    );
}

// Takes back the notice that nobody spoke, because the message about the stop
// says so already. The recording may still be on its way to done.
export async function settleNoSpeechNotice(sessionId: string): Promise<void> {
  await db
    .update(processingRuns)
    .set({ notificationStatus: "completed" })
    .where(
      and(
        eq(processingRuns.sessionId, sessionId),
        eq(processingRuns.kind, "recording"),
        eq(processingRuns.notificationStatus, "pending"),
      ),
    );
}
