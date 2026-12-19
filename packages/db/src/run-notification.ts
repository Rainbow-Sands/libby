import { sql, type SQL } from "drizzle-orm";

// The channel a regeneration, re-transcription or retry run tells when it
// finishes: the one /start gave the session's recording run, copied when the
// run is created. Only for a failed session that has no recap link in the
// channel, posted or on its way: a done session already has its link, so
// regenerating it (by an admin, or a campaign backfill going through every
// session) stays quiet as it always has. Nor while the failure notice is still
// queued, which could otherwise reach the channel after the new recap link.
export function laterRunNotification(sessionId: string): {
  notificationChannelId: SQL<string | null>;
  notificationStatus: SQL<"pending" | null>;
} {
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
          and (earlier.status = 'done' or earlier.notification_status = 'pending')
      )
    order by r.created_at
    limit 1
  )`;
  return {
    notificationChannelId: channel,
    notificationStatus: sql<"pending" | null>`case when ${channel} is not null then 'pending' end`,
  };
}
