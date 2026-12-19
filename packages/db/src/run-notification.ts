import { sql, type SQL } from "drizzle-orm";

// The channel a regeneration, re-transcription or retry run tells when it
// finishes: the one /start gave the session's recording run, copied when the
// run is created. Only until a recap link for the session has been posted:
// after that the channel already has the link, and a later run (an admin's
// regeneration, or a campaign backfill going through every session) stays
// quiet as it always has.
export function laterRunNotification(sessionId: string): {
  notificationChannelId: SQL<string | null>;
  notificationStatus: SQL<"pending" | null>;
} {
  const channel = sql<string | null>`(
    select r.notification_channel_id from processing_runs r
    where r.session_id = ${sessionId}
      and r.notification_channel_id is not null
      and not exists (
        select 1 from processing_runs posted
        where posted.session_id = ${sessionId}
          and posted.status = 'done'
          and posted.notification_status = 'completed'
      )
    order by r.created_at
    limit 1
  )`;
  return {
    notificationChannelId: channel,
    notificationStatus: sql<"pending" | null>`case when ${channel} is not null then 'pending' end`,
  };
}
