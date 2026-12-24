import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { billingChanged } from "./billing-waits.ts";
import { db } from "./client.ts";
import type { SubscriptionStatus } from "./domain.ts";
import { billingEvents, campaignMembers, sessions, users, worldPages } from "./schema.ts";
import {
  dmAccessEndedSql,
  dmBillingEnabled,
  dmTrialSessions,
  hasDmAccess,
  hasDmAccessSql,
  trialSessionsUsedSql,
  type DmAccessEnded,
} from "./users.ts";

// Where a user stands as a DM, for the account page and the subscribe flow.
export interface DmAccount {
  userId: string;
  isAdmin: boolean;
  dmFreeAccessSince: Date | null;
  dmCreditUntil: Date | null;
  subscriptionStatus: SubscriptionStatus;
  subscriptionRenewsAt: Date | null;
  subscriptionCancelsAtPeriodEnd: boolean;
  billingCustomerId: string | null;
  billingSubscriptionId: string | null;
  hasDmAccess: boolean;
  dmCampaignCount: number;
  // Null until their first web sign-in: a bot command can add someone first.
  lastSeenAt: Date | null;
  // Free access or credit a site admin ended, for why their sessions wait.
  accessEnded: DmAccessEnded | null;
  trial: TrialState;
}

// Whether the campaigns someone runs have both a recap and a world page, for
// what the web app says is still there once their access ended.
export async function hasRecapsAndWorld(userId: string): Promise<boolean> {
  const runs = sql`select ${campaignMembers.campaignId} from ${campaignMembers}
    where ${campaignMembers.userId} = ${userId} and ${campaignMembers.role} = 'dm'`;
  const result = await db.execute<{ both: boolean }>(sql`
    select exists (
      select 1 from ${sessions} where ${sessions.campaignId} in (${runs})
        and (${sessions.recap} is not null or ${sessions.recapSections} is not null)
    ) and exists (
      select 1 from ${worldPages} where ${worldPages.campaignId} in (${runs})
    ) as both`);
  return result[0]!.both;
}

// The session trial: `limit` 0 means there is none.
export interface TrialState {
  limit: number;
  used: number;
  remaining: number;
}

function trialState(used: number): TrialState {
  const limit = dmTrialSessions();
  return { limit, used, remaining: Math.max(0, limit - used) };
}

export async function getDmAccount(userId: string): Promise<DmAccount | null> {
  const [row] = await db
    .select({
      userId: users.id,
      isAdmin: users.isAdmin,
      dmFreeAccessSince: users.dmFreeAccessSince,
      dmCreditUntil: users.dmCreditUntil,
      subscriptionStatus: users.subscriptionStatus,
      subscriptionRenewsAt: users.subscriptionRenewsAt,
      subscriptionCancelsAtPeriodEnd: users.subscriptionCancelsAtPeriodEnd,
      billingCustomerId: users.billingCustomerId,
      billingSubscriptionId: users.billingSubscriptionId,
      lastSeenAt: users.lastSeenAt,
      dmCampaignCount: sql<number>`(
        select count(*)::int from "campaign_members" "dm_of"
        where "dm_of"."user_id" = "users"."id" and "dm_of"."role" = 'dm'
      )`,
      trialUsed: trialSessionsUsedSql(),
      accessEnded: dmAccessEndedSql(),
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return null;
  const { trialUsed, ...account } = row;
  return { ...account, hasDmAccess: hasDmAccess(row), trial: trialState(trialUsed) };
}

// Why Libby runs no AI for a DM: their sessions are recorded and saved, and
// wait to be written up. What ended comes before the trial: sessions run on a
// subscription, credit or free access count towards it, so that DM has usually
// "used" the trial too, but that isn't what stopped them. It is whichever ended
// last. Null when it isn't known (a former site admin): then say no reason.
export interface CampaignRefusal {
  reason:
    | "subscription_ended"
    | "credit_ended"
    | "credit_revoked"
    | "free_access_ended"
    | "trial_used"
    | "not_subscribed"
    | null;
  // What gets them going again: "renew" for anyone who once subscribed, even
  // when something else is what ended.
  action: "renew" | "subscribe";
}

// Null for someone who may, which takes DM access (a subscription
// that is past due, or cancelled but paid up, still gives it) or trial sessions
// left. The one rule, for the web app's pages and the bot. It never refuses a
// recording or an upload, nor a campaign while billing is on
// (mayCreateCampaign). While billing is off callers don't give the reason.
export function campaignRefusal(
  account: Pick<
    DmAccount,
    | "hasDmAccess"
    | "trial"
    | "subscriptionStatus"
    | "subscriptionRenewsAt"
    | "dmCreditUntil"
    | "accessEnded"
  >,
): CampaignRefusal | null {
  if (account.hasDmAccess || account.trial.remaining > 0) return null;
  // Without access, any credit they had is in the past.
  const { dmCreditUntil: creditEnd, subscriptionRenewsAt: subscriptionEnd, accessEnded } = account;
  const canceled = account.subscriptionStatus === "canceled";
  const action = canceled ? "renew" : "subscribe";
  // A canceled subscription's renewal date is the day it ended. When that is
  // missing or the same moment, the subscription: renewing it is the way back.
  const creditLast =
    creditEnd && (!canceled || (subscriptionEnd !== null && creditEnd > subscriptionEnd));
  const last = creditLast ? creditEnd : canceled ? subscriptionEnd : null;
  const revoked =
    accessEnded && accessEnded.what !== "admin" && (!last || accessEnded.at > last)
      ? accessEnded.what
      : null;
  // A subscription that ended on an unknown date stays the reason.
  if (revoked && !(canceled && !last)) {
    return { reason: revoked === "credit" ? "credit_revoked" : "free_access_ended", action };
  }
  if (creditLast) return { reason: "credit_ended", action };
  if (canceled) return { reason: "subscription_ended", action };
  if (account.trial.limit === 0) return { reason: "not_subscribed", action };
  return { reason: accessEnded ? null : "trial_used", action };
}

// Whether someone may create a campaign. With billing on anyone may: a group
// can't record without one, and a session not recorded is lost for good. With
// billing off it takes DM access an admin gave.
function mayCreateCampaign(account: Parameters<typeof campaignRefusal>[0]): boolean {
  return dmBillingEnabled() || campaignRefusal(account) === null;
}

// What the web app would let a Discord user do about running a game.
export interface CampaignCreation {
  allowed: boolean;
  // Why Libby would not write up their sessions yet; null when she would.
  refusal: CampaignRefusal | null;
  hasDmAccess: boolean;
  billingEnabled: boolean;
  trial: TrialState;
}

// Answers for people the web app has never seen, too: they start with the
// whole trial, and signing in makes anyone in `adminIds` (ADMIN_DISCORD_IDS)
// an admin. Someone who has signed in is judged by their row alone, since the
// list only applies at sign-in.
export async function getCampaignCreation(
  userId: string,
  adminIds: ReadonlySet<string>,
): Promise<CampaignCreation> {
  const account = await getDmAccount(userId);
  const adminAtSignIn = !account?.lastSeenAt && adminIds.has(userId);
  const standing = {
    hasDmAccess: (account?.hasDmAccess ?? false) || adminAtSignIn,
    trial: account?.trial ?? trialState(0),
  };
  const judged = {
    ...standing,
    subscriptionStatus: account?.subscriptionStatus ?? "none",
    subscriptionRenewsAt: account?.subscriptionRenewsAt ?? null,
    dmCreditUntil: account?.dmCreditUntil ?? null,
    accessEnded: account?.accessEnded ?? null,
  } as const;
  return {
    ...standing,
    allowed: mayCreateCampaign(judged),
    refusal: campaignRefusal(judged),
    billingEnabled: dmBillingEnabled(),
  };
}

// Stores the billing customer made for a user, unless one is already stored
// (two checkout clicks at once); returns whichever id the user now has.
export async function setBillingCustomer(userId: string, customerId: string): Promise<string> {
  const [row] = await db
    .update(users)
    .set({
      billingCustomerId: sql`coalesce(${users.billingCustomerId}, ${customerId})`,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId))
    .returning({ billingCustomerId: users.billingCustomerId });
  if (!row?.billingCustomerId) throw new Error(`No user ${userId} to attach a billing customer to`);
  return row.billingCustomerId;
}

// The provider's view of a customer's subscription at `fetchedAt`. Null
// fields mean the customer has no subscription worth showing.
export interface SubscriptionSnapshot {
  subscriptionId: string | null;
  status: SubscriptionStatus;
  renewsAt: Date | null;
  cancelsAtPeriodEnd: boolean;
  fetchedAt: Date;
}

// Writes a snapshot onto the customer's user. A snapshot fetched before the
// one already stored is ignored, so out-of-order webhooks can't roll a
// renewal back. Returns the user's id, or null when no user has this
// customer (or the stored state is newer).
export async function applySubscriptionSnapshot(
  customerId: string,
  snapshot: SubscriptionSnapshot,
): Promise<string | null> {
  const [row] = await db
    .update(users)
    .set({
      billingSubscriptionId: snapshot.subscriptionId,
      subscriptionStatus: snapshot.status,
      subscriptionRenewsAt: snapshot.renewsAt,
      subscriptionCancelsAtPeriodEnd: snapshot.cancelsAtPeriodEnd,
      subscriptionSyncedAt: snapshot.fetchedAt,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(users.billingCustomerId, customerId),
        or(isNull(users.subscriptionSyncedAt), lte(users.subscriptionSyncedAt, snapshot.fetchedAt)),
      ),
    )
    .returning({ id: users.id });
  if (row) await billingChanged(row.id);
  return row?.id ?? null;
}

// Claims a webhook event. Returns false when it was already handled, so a
// redelivery is acknowledged and skipped. An event whose handling failed is
// claimed again on the provider's retry.
export async function claimBillingEvent(event: {
  id: string;
  type: string;
  customerId: string | null;
}): Promise<boolean> {
  const [row] = await db
    .insert(billingEvents)
    .values(event)
    .onConflictDoUpdate({
      target: billingEvents.id,
      set: { type: event.type },
      setWhere: isNull(billingEvents.processedAt),
    })
    .returning({ id: billingEvents.id });
  return !!row;
}

export async function markBillingEventProcessed(eventId: string): Promise<void> {
  await db
    .update(billingEvents)
    .set({ processedAt: new Date() })
    .where(eq(billingEvents.id, eventId));
}

// Where a campaign's DM stands, for the campaign page, /start, uploads and
// Ask Libby. `canRun` is whether Libby would run AI on a new session: the DM
// has access, or trial sessions left. It never decides whether a session may
// be recorded or uploaded: without it the audio is saved and waits
// (billing-waits.ts), Ask Libby is closed, and everything already written
// stays readable. A campaign with several DMs uses the best placed one; one
// with no DM row never waits, nor does any campaign while billing is off.
export interface CampaignDmState {
  dm: {
    id: string;
    username: string;
    hasDmAccess: boolean;
    dmFreeAccessSince: Date | null;
    dmCreditUntil: Date | null;
    subscriptionStatus: SubscriptionStatus;
    subscriptionRenewsAt: Date | null;
    subscriptionCancelsAtPeriodEnd: boolean;
    billingSubscriptionId: string | null;
  } | null;
  trial: TrialState;
  // True while sessions run on the trial rather than on access.
  onTrial: boolean;
  canRun: boolean;
  // Why new sessions would wait (campaignRefusal); null while they wouldn't.
  pausedFor: CampaignRefusal | null;
}

export async function getCampaignDmState(campaignId: string): Promise<CampaignDmState> {
  const [row] = await db
    .select({
      id: users.id,
      username: users.username,
      isAdmin: users.isAdmin,
      dmFreeAccessSince: users.dmFreeAccessSince,
      dmCreditUntil: users.dmCreditUntil,
      subscriptionStatus: users.subscriptionStatus,
      subscriptionRenewsAt: users.subscriptionRenewsAt,
      subscriptionCancelsAtPeriodEnd: users.subscriptionCancelsAtPeriodEnd,
      billingSubscriptionId: users.billingSubscriptionId,
      access: hasDmAccessSql(),
      trialUsed: trialSessionsUsedSql(),
      accessEnded: dmAccessEndedSql(),
    })
    .from(campaignMembers)
    .innerJoin(users, eq(users.id, campaignMembers.userId))
    .where(sql`${campaignMembers.campaignId} = ${campaignId} and ${campaignMembers.role} = 'dm'`)
    .orderBy(sql`${hasDmAccessSql()} desc`, sql`${trialSessionsUsedSql()} asc`)
    .limit(1);
  if (!row) {
    return { dm: null, trial: trialState(0), onTrial: false, canRun: true, pausedFor: null };
  }
  const { access, trialUsed, isAdmin: _isAdmin, accessEnded, ...dm } = row;
  const trial = trialState(trialUsed);
  // With billing off nothing waits (see dmBillingEnabled).
  const canRun = access || trial.remaining > 0 || !dmBillingEnabled();
  return {
    dm: { ...dm, hasDmAccess: access },
    trial,
    onTrial: !access && trial.remaining > 0,
    canRun,
    pausedFor: canRun ? null : campaignRefusal({ ...dm, accessEnded, hasDmAccess: access, trial }),
  };
}
