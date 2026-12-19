import { sql, type SQL } from "drizzle-orm";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";

// Work held for a slow provider: a request that got no answer within its
// timeout is sent again a minute later without spending an attempt (the
// worker's outage.ts, tooSlow and slowHold). Unlike a busy provider (429) or
// an outage, nothing records the provider itself: the held work waits under
// the busy reasons, and only its next job carries `slowHolds`. So a hold is
// slow when the job that will resume it, still queued or running, carries
// it. Every slow hold sends a fresh job (retry_count 0); pg-boss retries
// reuse the payload, so a retry still carries `slowHolds` while it spends
// attempts after an ordinary failure, or after a slow answer past the
// resend limit. Only first deliveries, queued ("created") or running, count.
//
// The pg-boss queues are read only while some run or world update waits
// under a busy reason: each branch is gated by an uncorrelated EXISTS, which
// Postgres checks once before scanning (a one-time filter), so the badge on
// every admin page costs one small lookup when nothing is held.
//
// One row per held stage (a session's run, or its world update), with the
// session's campaign and the wait's reason, and when its work is next sent:
// the earliest queued job's start, null while every such job is running.
export function slowHoldsSql() {
  return sql`
    select 'run' as stage, s.id as session_id, s.campaign_id, r.waiting_for as reason,
      min(j.start_after) filter (where j.state = 'created') as resend_at
    from pgboss.job j
    join processing_runs r on r.id::text = j.data->>'runId'
    join sessions s on s.active_run_id = r.id
    where j.name in (${JOB_QUEUES.advanceProcessingRun}, ${JOB_QUEUES.transcribeSegment}, ${JOB_QUEUES.detectSpeakers})
      and j.state in ('created', 'active')
      and j.retry_count = 0
      and coalesce((j.data->>'slowHolds')::int, 0) > 0
      and r.waiting_for in ('transcription_busy', 'recaps_busy', 'diarization_busy')
      and exists (select 1 from processing_runs held where held.waiting_for in ('transcription_busy', 'recaps_busy', 'diarization_busy'))
    group by s.id, s.campaign_id, r.waiting_for
    union all
    select 'world', w.session_id, w.campaign_id, w.waiting_for,
      min(j.start_after) filter (where j.state = 'created')
    from pgboss.job j
    join world_updates w on w.campaign_id::text = j.data->>'campaignId'
    where j.name = ${JOB_QUEUES.updateCampaignWorld}
      and j.state in ('created', 'active')
      and j.retry_count = 0
      and coalesce((j.data->>'slowHolds')::int, 0) > 0
      and w.status = 'pending'
      and w.waiting_for in ('transcription_busy', 'recaps_busy', 'diarization_busy')
      and exists (
        select 1 from world_updates held
        where held.status = 'pending' and held.waiting_for in ('transcription_busy', 'recaps_busy', 'diarization_busy')
      )
    group by w.session_id, w.campaign_id, w.waiting_for
  `;
}

// The provider and job each slow hold is counted under on the failures page
// and in the badge: the provider the held job goes to now (the campaign's
// override, else the default), the one its next request tries. Distinct, so
// a provider slow for one job is counted once however much work it holds.
// The provider is null when the job has none assigned any more. Sessions in
// `leaveOut` (a subquery of session ids: those listed as failed or stuck)
// are not counted.
export function slowProvidersSql(leaveOut?: SQL) {
  return sql`
    with slow as (${slowHoldsSql()}),
    jobs as (
      select distinct campaign_id,
        case reason
          when 'transcription_busy' then 'transcription'
          when 'recaps_busy' then 'recaps'
          else 'diarization'
        end as job
      from slow
      ${leaveOut ? sql`where session_id not in (${leaveOut})` : sql``}
    )
    select distinct coalesce(
      (select a.provider_id from ai_model_assignments a
        where a.campaign_id = jobs.campaign_id and a.job = jobs.job),
      (select a.provider_id from ai_model_assignments a
        where a.campaign_id is null and a.job = jobs.job)
    ) as provider_id, jobs.job
    from jobs
  `;
}

export interface AiSlowHold {
  stage: "run" | "world";
  sessionId: string;
  // When the held work is sent again; null while it is being sent.
  resendAt: Date | null;
}

// Every slow hold, for listAiSettingsWaits to tell from a busy one.
export async function listAiSlowHolds(): Promise<AiSlowHold[]> {
  const rows = await db.execute<{
    stage: "run" | "world";
    session_id: string;
    resend_ms: number | null;
  }>(sql`
    select stage, session_id,
      (extract(epoch from min(resend_at)) * 1000)::float8 as resend_ms
    from (${slowHoldsSql()}) slow
    group by stage, session_id
  `);
  return rows.map((row) => ({
    stage: row.stage,
    sessionId: row.session_id,
    resendAt: row.resend_ms === null ? null : new Date(row.resend_ms),
  }));
}
