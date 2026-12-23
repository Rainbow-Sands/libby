import { sql, type SQL } from "drizzle-orm";
import { notesHoldLeftOutSql } from "./speaker-naming.ts";
import { STUCK_PROCESSING_MS } from "./stuck-times.ts";
import {
  dmBillingEnabled,
  dmTrialSessions,
  hasDmAccessSql,
  trialSessionsUsedSql,
} from "./users.ts";

// SQL about AI work that waits for a DM's billing (billing-waits.ts), shared
// with the failures page's rules and the session pages. It lives apart from
// both so they can use it without an import cycle. Each takes the alias a
// sessions row is in scope under.

const utcNow = sql`(now() at time zone 'UTC')`;

const dmsOf = (s: SQL) =>
  sql`"campaign_members" "dm_of" join "users" on "users"."id" = "dm_of"."user_id"
    where "dm_of"."campaign_id" = ${s}."campaign_id" and "dm_of"."role" = 'dm'`;

// Whether the session's campaign has a DM with access (hasDmAccessSql), or
// needs none: billing is off, or nobody DMs it.
export function sessionCoveredSql(alias = "sessions"): SQL<boolean> {
  if (!dmBillingEnabled()) return sql<boolean>`true`;
  const s = sql.identifier(alias);
  return sql<boolean>`(
    not exists (select 1 from ${dmsOf(sql`${s}`)})
    or exists (select 1 from ${dmsOf(sql`${s}`)} and ${hasDmAccessSql()})
  )`;
}

// What the AI work is for: a run of the session, its world update, or its
// recap's links.
export type SessionAiWork = "run" | "world" | "links";

// Whether Libby has yet to do this work for the session once. What let her
// start on a session (its trial slot, or access that has since ended) covers
// it until its first run has finished, with its first world update and links:
// anything after that, such as a regeneration or renamed voices, needs billing
// of its own, or it could be repeated for free without end. A session is
// "done" from its first finished run on, also while a later one runs or after
// one failed. One that failed before that gave its slot back, and takes another
// when it is run again (laterRunSession).
export function firstTimeSql(alias: string, work: SessionAiWork): SQL<boolean> {
  const s = sql.identifier(alias);
  switch (work) {
    case "run":
      return sql<boolean>`${s}."status" not in ('done', 'failed')`;
    case "world":
      return sql<boolean>`not exists (
        select 1 from "world_updates" "applied"
        where "applied"."session_id" = ${s}."id" and "applied"."status" = 'done'
      )`;
    case "links":
      return sql<boolean>`not exists (
        select 1 from "world_recap_link_runs" "linked" where "linked"."session_id" = ${s}."id"
      )`;
  }
}

// Whether the session's trial slot sees this work through.
export function seenThroughSql(alias = "sessions", work: SessionAiWork = "run"): SQL<boolean> {
  const s = sql.identifier(alias);
  return sql<boolean>`coalesce(${s}."billing_basis" = 'trial' and ${firstTimeSql(alias, work)}, false)`;
}

// Whether Libby may run AI on the session now: its trial slot sees it through,
// its campaign is covered, or a DM of it has a trial slot free. A session let
// through on access that has since ended counts towards the trial already, so
// for its first time it needs no free slot, only to be within the limit.
// claimInference is what takes the slot.
export function mayRunAiSql(alias = "sessions", work: SessionAiWork = "run"): SQL<boolean> {
  if (!dmBillingEnabled()) return sql<boolean>`true`;
  const s = sql.identifier(alias);
  return sql<boolean>`(
    ${seenThroughSql(alias, work)}
    or ${sessionCoveredSql(alias)}
    or exists (
      select 1 from ${dmsOf(sql`${s}`)}
        and ${trialSessionsUsedSql()} < ${dmTrialSessions()}::int
          + (case when ${s}."billing_basis" is not null and ${s}."status" <> 'failed'
            and ${firstTimeSql(alias, work)} then 1 else 0 end)
    )
  )`;
}

// Whether a run of the session in scope as `alias`, parked for billing, keeps
// the world chain from later sessions: only while the world still needs what
// it makes. The world has not settled the session (one skipped for want of a
// ledger can still join, requeueWorldUpdate), nor gone past it, and no
// earlier run gave it a ledger it may use (notesHoldLeftOutSql). A finished session's parked rewrite may wait
// for good, and the world can be written without it.
export function parkedRunHoldsWorldSql(alias = "sessions"): SQL<boolean> {
  const s = sql.identifier(alias);
  return sql<boolean>`(
    not exists (
      select 1 from "world_updates" "settled"
      where "settled"."session_id" = ${s}."id" and "settled"."status" not in ('pending', 'skipped')
    )
    and not exists (
      select 1 from "world_updates" "past" join "sessions" "past_session"
        on "past_session"."id" = "past"."session_id"
      where "past"."campaign_id" = ${s}."campaign_id" and "past"."status" = 'done'
        and "past_session"."started_at" >= ${s}."started_at"
    )
    and not exists (
      select 1 from "session_artifacts" "ledger"
      where "ledger"."session_id" = ${s}."id" and "ledger"."is_current"
        and "ledger"."kind" = 'session_ledger'
        and not ${notesHoldLeftOutSql(alias)}
    )
  )`;
}

// Whether the world chain, parked at the session, may go on: its world update
// may run, and no parked run that it needs first is still held.
function worldMayRunSql(alias: string): SQL<boolean> {
  const s = sql.identifier(alias);
  return sql<boolean>`(${mayRunAiSql(alias, "world")} and (
    ${mayRunAiSql(alias)}
    or not ${parkedRunHoldsWorldSql(alias)}
    or not exists (
      select 1 from "processing_runs" "needed_run"
      where "needed_run"."id" = ${s}."active_run_id"
        and "needed_run"."billing_waiting_since" is not null
    )
  ))`;
}

// The same for the campaign work of the campaign_billing_waits row in scope as
// "wait". A backfill regenerates the session, so it goes by a run's rule.
export function mayRunWaitSql(alias: string): SQL<boolean> {
  return sql<boolean>`(case "wait"."work"
    when 'world' then ${worldMayRunSql(alias)}
    when 'links' then ${mayRunAiSql(alias, "links")}
    else ${mayRunAiSql(alias)}
  end)`;
}

// Whether an earlier session of the campaign is parked for billing and could
// run now, so it goes first. One that can't run holds up nobody.
export function earlierParkedSql(alias = "sessions"): SQL<boolean> {
  const s = sql.identifier(alias);
  return sql<boolean>`exists (
    select 1 from "sessions" "earlier"
    join "processing_runs" "earlier_run" on "earlier_run"."id" = "earlier"."active_run_id"
    where "earlier"."campaign_id" = ${s}."campaign_id"
      and ("earlier"."started_at", "earlier"."id") < (${s}."started_at", ${s}."id")
      and "earlier_run"."billing_waiting_since" is not null
      and ${mayRunAiSql("earlier")}
  )`;
}

// Whether Libby is processing an earlier session of the campaign, whose recap
// and world a later one builds on. A run that has not moved for
// STUCK_PROCESSING_MS, one still recording, and a room recording waiting for
// people to name its voices don't count, so none of them holds up the
// sessions behind it.
export function earlierWorkingSql(alias = "sessions"): SQL<boolean> {
  const s = sql.identifier(alias);
  return sql<boolean>`exists (
    select 1 from "sessions" "earlier"
    join "processing_runs" "earlier_run" on "earlier_run"."id" = "earlier"."active_run_id"
    where "earlier"."campaign_id" = ${s}."campaign_id"
      and ("earlier"."started_at", "earlier"."id") < (${s}."started_at", ${s}."id")
      and "earlier_run"."billing_waiting_since" is null
      and "earlier_run"."status" not in ('recording', 'done', 'failed')
      and not ("earlier_run"."status" = 'transcribing' and "earlier"."source" = 'room'
        and "earlier"."speakers_confirmed_at" is null)
      and greatest("earlier_run"."updated_at", (
        select max("clip"."updated_at") from "session_segments" "clip"
        where "clip"."transcription_run_id" = "earlier_run"."id"
      )) > ${utcNow} - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})
  )`;
}

// When billing last became active for one of the campaign's DMs, as far as is
// recorded. Null when nothing says.
function billingChangedSql(alias: string): SQL {
  const s = sql.identifier(alias);
  return sql`(
    select max(greatest("users"."dm_free_access_since", "users"."subscription_synced_at", (
      select max("grant"."created_at") from "dm_access_grants" "grant"
      where "grant"."user_id" = "users"."id"
    ))) at time zone 'UTC'
    from ${dmsOf(sql`${s}`)}
  )`;
}

// Whether the session in scope as sessions, whose run in scope as
// processing_runs is parked for billing, should have been started by now:
// billing is active and it is its turn, yet nothing in its campaign has moved
// and its DM's billing hasn't changed for STUCK_PROCESSING_MS. The worker's
// sweep starts such a run within a minute, so this means it isn't working.
// Until then a parked run is waiting, never stuck.
export function billingOverdueSql(): SQL<boolean> {
  return sql<boolean>`(
    ${mayRunAiSql()}
    and not ${earlierParkedSql()}
    and not ${earlierWorkingSql()}
    and greatest("processing_runs"."updated_at", ${billingChangedSql("sessions")}, (
      select max(coalesce("sibling_run"."finished_at", "sibling_run"."updated_at"))
      from "sessions" "sibling"
      join "processing_runs" "sibling_run" on "sibling_run"."session_id" = "sibling"."id"
      where "sibling"."campaign_id" = "sessions"."campaign_id"
    ), (
      select max("chain"."updated_at") from "world_updates" "chain"
      where "chain"."campaign_id" = "sessions"."campaign_id"
    )) < ${utcNow} - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})
  )`;
}

// Whether the campaign's world chain (or the recap backfill it waits for) is
// parked for billing, and so not stuck: true until billing has been active
// for STUCK_PROCESSING_MS without the sweep waking it.
export function worldParkedSql(campaignId: SQL): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from "campaign_billing_waits" "wait"
    left join "sessions" "wait_session" on "wait_session"."id" = "wait"."session_id"
    where "wait"."campaign_id" = ${campaignId}
      and "wait"."work" in ('world', 'backfill')
      and not (
        ${mayRunWaitSql("wait_session")}
        and greatest("wait"."since", ${billingChangedSql("wait_session")})
          < ${utcNow} - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})
      )
  )`;
}

// Whether the active run of the session in scope as `active` keeps the world
// chain from taking a session that started at `startedAt`. Any run in progress
// does, except one parked for billing, which may wait for months: that only
// does for an earlier session the world still needs it for.
export function holdsUpWorldSql(startedAt: SQL): SQL<boolean> {
  return sql<boolean>`("active"."active_run_id" is not null and not (
    ("active"."started_at" > ${startedAt} or not ${parkedRunHoldsWorldSql("active")})
    and exists (
      select 1 from "processing_runs" "parked_run"
      where "parked_run"."id" = "active"."active_run_id"
        and "parked_run"."billing_waiting_since" is not null
    )
  ))`;
}

// How a billing wait shows on the pages: "billing" while billing is inactive,
// "billing_queued" once it is active and the work waits for its turn.
const waitReason = (mayRun: SQL<boolean>) =>
  sql`case when ${mayRun} then 'billing_queued' else 'billing' end`;

// The billing wait of the run in scope as processing_runs, of the session in
// scope as sessions. Null when the run isn't waiting for billing.
export function runBillingWaitSql(): SQL<"billing" | "billing_queued" | null> {
  return sql<
    "billing" | "billing_queued" | null
  >`case when "processing_runs"."billing_waiting_since" is not null then ${waitReason(mayRunAiSql())} end`;
}

// The same for the world update of the session in scope as sessions: its
// campaign's world chain is parked at it.
export function worldBillingWaitSql(): SQL<"billing" | "billing_queued" | null> {
  return sql<"billing" | "billing_queued" | null>`(
    select ${waitReason(worldMayRunSql("sessions"))} from "campaign_billing_waits" "wait"
    where "wait"."session_id" = "sessions"."id" and "wait"."work" = 'world'
  )`;
}
