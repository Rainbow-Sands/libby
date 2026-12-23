import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DatabaseTransaction } from "./client.ts";
import { processingRuns } from "./schema.ts";

// How long the notice of a recording that ended without a recap waits (it
// failed, or nobody spoke). When the bot can say so in its own message about
// the stop, it takes the notice back meanwhile (settleFailureNotice,
// settleNoSpeechNotice).
export const NOTICE_DELAY_SECONDS = 60;

// The channel a regeneration, re-transcription or retry run tells when it
// finishes: the one /start gave the session's recording run, copied when the
// run is created. Only for a failed session that has no recap link in the
// channel, posted or on its way: a done session already has its link, so
// regenerating it (by an admin, or a campaign backfill going through every
// session) stays quiet as it always has.
//
// A failure notice still queued is taken back first, since it could otherwise
// reach the channel after the new recap link; its empty status lets this run
// post one if it fails too (failRun). Call it holding the session's lock, in
// the transaction that inserts the run.
export async function laterRunNotification(
  tx: DatabaseTransaction,
  sessionId: string,
): Promise<{
  notificationChannelId: SQL<string | null>;
  notificationStatus: SQL<"pending" | null>;
}> {
  await tx
    .update(processingRuns)
    .set({ notificationStatus: null })
    .where(
      and(
        eq(processingRuns.sessionId, sessionId),
        eq(processingRuns.status, "failed"),
        eq(processingRuns.notificationStatus, "pending"),
      ),
    );
  const channel = sql<string | null>`(
    select r.notification_channel_id from processing_runs r
    where r.session_id = ${sessionId}
      and r.notification_channel_id is not null
      and exists (
        select 1 from sessions s where s.id = ${sessionId} and s.status = 'failed'
      )
      and not exists (
        select 1 from processing_runs earlier
        where earlier.session_id = ${sessionId}
          and earlier.notification_status in ('pending', 'completed')
          and earlier.status = 'done'
      )
    order by r.created_at
    limit 1
  )`;
  return {
    notificationChannelId: channel,
    notificationStatus: sql<"pending" | null>`case when ${channel} is not null then 'pending' end`,
  };
}
