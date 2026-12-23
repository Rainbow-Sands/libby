import { desc, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "./client.ts";
import {
  DM_SUBSCRIPTION_STATUSES,
  type DmGrantAction,
  type DmGrantSource,
  type SubscriptionStatus,
} from "./domain.ts";
import { campaignMembers, campaigns, dmAccessGrants, users } from "./schema.ts";

const DM_STATUS_LIST = sql.raw(DM_SUBSCRIPTION_STATUSES.map((status) => `'${status}'`).join(", "));

// Whether Libby charges DMs: PADDLE_PRICE_ID is set (the web app refuses a
// partial Paddle configuration, so the price id stands for all of it). Every
// service that checks a campaign's standing reads it, the bot included. Off,
// nothing is gated on billing: no trial, and no session ever waits for it.
// Campaign creation still takes DM access (an admin, or free access an admin
// gives), as it did before billing. Read lazily, like DATABASE_URL, so
// importing this package reads no env.
export function dmBillingEnabled(): boolean {
  return (process.env.PADDLE_PRICE_ID ?? "").trim() !== "";
}

// How many sessions Libby processes for a DM without access before they pay, from
// DM_TRIAL_SESSIONS. Unset or 0 means no trial, and there is none while
// billing is off.
export function dmTrialSessions(): number {
  if (!dmBillingEnabled()) return 0;
  const value = Number.parseInt(process.env.DM_TRIAL_SESSIONS ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

// Whether the users row in scope can run games without the trial: an admin,
// free access, unexpired credit, or a subscription that is paid up (or whose
// payment is still being retried). The one rule, shared by campaign creation,
// campaign pauses, the account page and the admin page.
// Written with qualified raw names: Drizzle leaves column names unqualified
// in single-table queries, which would be ambiguous inside the subqueries
// these are used next to.
export function hasDmAccessSql(): SQL<boolean> {
  return sql<boolean>`("users"."is_admin" or "users"."dm_free_access_since" is not null or coalesce("users"."dm_credit_until" > now(), false) or "users"."subscription_status" in (${DM_STATUS_LIST}))`;
}

export function hasDmAccess(
  user: {
    isAdmin: boolean;
    dmFreeAccessSince: Date | null;
    dmCreditUntil: Date | null;
    subscriptionStatus: SubscriptionStatus;
  },
  now = new Date(),
): boolean {
  return (
    user.isAdmin ||
    user.dmFreeAccessSince !== null ||
    (user.dmCreditUntil !== null && user.dmCreditUntil > now) ||
    (DM_SUBSCRIPTION_STATUSES as readonly string[]).includes(user.subscriptionStatus)
  );
}

// Trial sessions a DM has used: every session in a campaign they DM that Libby
// has run AI on (sessions.billing_basis) and that has not failed. A session
// counts from the first time she does, taken under a lock (claimInference) so
// two at once can't both take the last one; one that is only recorded, waiting
// for billing, doesn't count. It stops counting if it fails (a broken
// upload), and takes a slot again when it is run again. Deleting a session doesn't give its slot back: deleteSession adds
// it to users.dm_trial_sessions_deleted.
// For the users row in scope (see hasDmAccessSql on the raw names).
export function trialSessionsUsedSql(): SQL<number> {
  return sql<number>`((
    select count(*)::int from "sessions" "trial_session"
    join "campaign_members" "trial_dm"
      on "trial_dm"."campaign_id" = "trial_session"."campaign_id"
    where "trial_dm"."user_id" = "users"."id"
      and "trial_dm"."role" = 'dm'
      and "trial_session"."status" <> 'failed'
      and "trial_session"."billing_basis" is not null
  ) + "users"."dm_trial_sessions_deleted")`;
}

// The last time a site admin ended a DM's free access, took back their credit,
// or ended their own time as a site admin.
export interface DmAccessEnded {
  what: "free_access" | "credit" | "admin";
  at: Date;
}

// That, for the users row in scope, from the audit lists. Null once Libby has
// written up a trial session since, whenever it was played, or is working on
// one: then the trial is what they went on with, and what ran out.
export function dmAccessEndedSql() {
  return sql<DmAccessEnded | null>`(
    select json_build_object('what', "ended"."what",
      'at', extract(epoch from "ended"."at") * 1000)
    from (
      select case "action" when 'revoke_free_access' then 'free_access' else 'credit' end as "what",
        "created_at" as "at"
      from "dm_access_grants"
      where "user_id" = "users"."id" and "action" in ('revoke_free_access', 'revoke_credit')
      union all
      select 'admin', "created_at" from "admin_role_changes"
      where "user_id" = "users"."id" and "action" = 'revoke'
      order by "at" desc limit 1
    ) "ended"
    where not exists (
      select 1 from "sessions" "after"
      join "campaign_members" "after_dm" on "after_dm"."campaign_id" = "after"."campaign_id"
      where "after_dm"."user_id" = "users"."id" and "after_dm"."role" = 'dm'
        and "after"."billing_basis" = 'trial' and "after"."status" <> 'failed'
        and exists (
          select 1 from "processing_runs" "work" where "work"."session_id" = "after"."id"
            and (("work"."status" = 'done'
                and "work"."finished_at" > ("ended"."at" at time zone 'UTC'))
              or ("work"."id" = "after"."active_run_id" and "work"."billing_waiting_since" is null))
        )
    )
  )`.mapWith((ended: { what: DmAccessEnded["what"]; at: number }) => ({
    what: ended.what,
    at: new Date(ended.at),
  }));
}

export interface AdminUserSummary {
  id: string;
  username: string;
  isAdmin: boolean;
  subscriptionStatus: SubscriptionStatus;
  subscriptionRenewsAt: Date | null;
  subscriptionCancelsAtPeriodEnd: boolean;
  dmFreeAccessSince: Date | null;
  dmCreditUntil: Date | null;
  trialUsed: number;
  lastSeenAt: Date | null;
  createdAt: Date;
  dmCount: number;
  playerCount: number;
}

export async function listUsersForAdmin(): Promise<AdminUserSummary[]> {
  return db
    .select({
      id: users.id,
      username: users.username,
      isAdmin: users.isAdmin,
      subscriptionStatus: users.subscriptionStatus,
      subscriptionRenewsAt: users.subscriptionRenewsAt,
      subscriptionCancelsAtPeriodEnd: users.subscriptionCancelsAtPeriodEnd,
      dmFreeAccessSince: users.dmFreeAccessSince,
      dmCreditUntil: users.dmCreditUntil,
      trialUsed: trialSessionsUsedSql(),
      lastSeenAt: users.lastSeenAt,
      createdAt: users.createdAt,
      dmCount: sql<number>`count(*) filter (where ${campaignMembers.role} = 'dm')::int`,
      playerCount: sql<number>`count(*) filter (where ${campaignMembers.role} = 'player')::int`,
    })
    .from(users)
    .leftJoin(campaignMembers, eq(campaignMembers.userId, users.id))
    .groupBy(users.id)
    .orderBy(sql`${users.lastSeenAt} desc nulls last`, users.username);
}

export interface DmGrantEntry {
  id: string;
  userId: string;
  username: string;
  action: DmGrantAction;
  source: DmGrantSource;
  months: number | null;
  actorUsername: string | null;
  campaignName: string | null;
  creditUntil: Date | null;
  createdAt: Date;
}

// The newest grants and revocations, for the admin audit trail.
export async function listRecentDmGrants(limit = 25): Promise<DmGrantEntry[]> {
  const subject = alias(users, "subject");
  const actor = alias(users, "actor");
  return db
    .select({
      id: dmAccessGrants.id,
      userId: dmAccessGrants.userId,
      username: subject.username,
      action: dmAccessGrants.action,
      source: dmAccessGrants.source,
      months: dmAccessGrants.months,
      actorUsername: actor.username,
      campaignName: campaigns.name,
      creditUntil: dmAccessGrants.creditUntil,
      createdAt: dmAccessGrants.createdAt,
    })
    .from(dmAccessGrants)
    .innerJoin(subject, eq(subject.id, dmAccessGrants.userId))
    .leftJoin(actor, eq(actor.id, dmAccessGrants.actorUserId))
    .leftJoin(campaigns, eq(campaigns.id, dmAccessGrants.campaignId))
    .orderBy(desc(dmAccessGrants.createdAt))
    .limit(limit);
}
