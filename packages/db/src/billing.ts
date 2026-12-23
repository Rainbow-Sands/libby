import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "./client.ts";
import type { SubscriptionStatus } from "./domain.ts";
import { billingEvents, campaignMembers, users } from "./schema.ts";
import {
  dmBillingEnabled,
  dmTrialSessions,
  hasDmAccess,
  hasDmAccessSql,
  trialSessionsUsedSql,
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
  trial: TrialState;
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
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return null;
  const { trialUsed, ...account } = row;
  return { ...account, hasDmAccess: hasDmAccess(row), trial: trialState(trialUsed) };
}

// Why someone may not run games: create a campaign, or start sessions in one
// they DM. A subscription or credit that ended comes before the trial: sessions
// run on either count towards it, so that DM has usually "used" the trial too,
// but that isn't what stopped them. Of the two, it is whichever ended last.
export interface CampaignRefusal {
  reason: "subscription_ended" | "credit_ended" | "trial_used" | "not_subscribed";
  // What gets them going again: "renew" for anyone who once subscribed, even
  // when credit is what ran out.
  action: "renew" | "subscribe";
}

// Null for someone who may, which takes DM access (a subscription
// that is past due, or cancelled but paid up, still gives it) or trial sessions
// left. The one rule, for the web app's pages and the bot.
// While billing is off the refusal stands, but callers don't give the reason.
export function campaignRefusal(
  account: Pick<
    DmAccount,
    "hasDmAccess" | "trial" | "subscriptionStatus" | "subscriptionRenewsAt" | "dmCreditUntil"
  >,
): CampaignRefusal | null {
  if (account.hasDmAccess || account.trial.remaining > 0) return null;
  // Without access, any credit they had is in the past.
  const { dmCreditUntil: creditEnd, subscriptionRenewsAt: subscriptionEnd } = account;
  if (account.subscriptionStatus === "canceled") {
    // A canceled subscription's renewal date is the day it ended. When that is
    // missing or the same moment, the subscription: renewing it is the way back.
    const creditLast = creditEnd && subscriptionEnd && creditEnd > subscriptionEnd;
    return { reason: creditLast ? "credit_ended" : "subscription_ended", action: "renew" };
  }
  if (creditEnd) return { reason: "credit_ended", action: "subscribe" };
  return { reason: account.trial.limit > 0 ? "trial_used" : "not_subscribed", action: "subscribe" };
}

// What the web app would let a Discord user do about running a game.
export interface CampaignCreation {
  allowed: boolean;
  // Null when allowed.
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
  const refusal = campaignRefusal({
    ...standing,
    subscriptionStatus: account?.subscriptionStatus ?? "none",
    subscriptionRenewsAt: account?.subscriptionRenewsAt ?? null,
    dmCreditUntil: account?.dmCreditUntil ?? null,
  });
  return {
    ...standing,
    allowed: refusal === null,
    refusal,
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
// Ask Libby. `canRun` is whether new sessions may start: the DM has access,
// or trial sessions left. A campaign that can't run is paused: it stays
// readable, nothing is deleted, and it resumes as soon as the DM has access
// again. A campaign with several DMs uses the best placed one; one with no
// DM row is never paused, nor is any campaign while billing is off.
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
  // Why a campaign that can't run is paused (campaignRefusal); null while it can.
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
    })
    .from(campaignMembers)
    .innerJoin(users, eq(users.id, campaignMembers.userId))
    .where(sql`${campaignMembers.campaignId} = ${campaignId} and ${campaignMembers.role} = 'dm'`)
    .orderBy(sql`${hasDmAccessSql()} desc`, sql`${trialSessionsUsedSql()} asc`)
    .limit(1);
  if (!row) {
    return { dm: null, trial: trialState(0), onTrial: false, canRun: true, pausedFor: null };
  }
  const { access, trialUsed, isAdmin: _isAdmin, ...dm } = row;
  const trial = trialState(trialUsed);
  // With billing off a campaign never pauses (see dmBillingEnabled).
  const canRun = access || trial.remaining > 0 || !dmBillingEnabled();
  return {
    dm: { ...dm, hasDmAccess: access },
    trial,
    onTrial: !access && trial.remaining > 0,
    canRun,
    pausedFor: canRun ? null : campaignRefusal({ ...dm, hasDmAccess: access, trial }),
  };
}
