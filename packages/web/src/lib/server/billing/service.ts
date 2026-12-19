import {
  DM_SUBSCRIPTION_STATUSES,
  applySubscriptionSnapshot,
  claimBillingEvent,
  getDmAccount,
  grantDmCredit,
  markBillingEventProcessed,
  revokeDmCredit,
  setBillingCustomer,
  type DmCreditChange,
  type SubscriptionSnapshot,
} from "@rainbot/db";
import {
  WebhookSignatureError,
  type BillingProvider,
  type ClientCheckout,
  type Sponsorship,
} from "./provider.ts";

// Libby's billing flows over a BillingProvider. Every function takes the
// provider so tests can pass a fake; routes pass `billing` from ./index.ts.

interface User {
  id: string;
  username: string;
}

const LIVE = DM_SUBSCRIPTION_STATUSES as readonly string[];

// What the browser opens for a DM subscription. A returning DM pays as the
// customer they already are.
export async function startSubscriptionCheckout(
  provider: BillingProvider,
  user: User,
): Promise<ClientCheckout> {
  const account = await getDmAccount(user.id);
  if (!account) throw new Error(`No user ${user.id}`);
  return provider.createSubscriptionCheckout({
    userId: user.id,
    customerId: account.billingCustomerId,
  });
}

export async function startSponsorshipCheckout(
  provider: BillingProvider,
  sponsor: User,
  sponsorship: Sponsorship,
): Promise<ClientCheckout> {
  const account = await getDmAccount(sponsor.id);
  if (!account) throw new Error(`No user ${sponsor.id}`);
  return provider.createSponsorshipCheckout({
    customerId: account.billingCustomerId,
    sponsorship,
  });
}

// A link to the provider's customer portal, or null for someone who has
// never paid (nothing to manage there).
export async function openBillingPortal(
  provider: BillingProvider,
  userId: string,
): Promise<string | null> {
  const account = await getDmAccount(userId);
  if (!account?.billingCustomerId) return null;
  return provider.createPortal({
    customerId: account.billingCustomerId,
    subscriptionId: account.billingSubscriptionId,
  });
}

// Re-reads the customer's subscription from the provider and stores it. Safe
// to repeat and to run out of order: the newest fetch wins.
export async function syncCustomer(
  provider: BillingProvider,
  customerId: string,
): Promise<SubscriptionSnapshot> {
  const snapshot = await provider.getSubscription(customerId);
  await applySubscriptionSnapshot(customerId, snapshot);
  return snapshot;
}

// A DM who subscribes while holding credit pays for their first month at
// checkout, so that month starts when the credit runs out: the next charge
// moves back by the credit still left. Only a charge that comes before the
// credit ends is moved, so repeating this (webhook and return page) moves it
// once.
async function startBillingAfterCredit(
  provider: BillingProvider,
  userId: string,
  customerId: string,
  snapshot: SubscriptionSnapshot,
): Promise<void> {
  if (!snapshot.subscriptionId || !snapshot.renewsAt || snapshot.cancelsAtPeriodEnd) return;
  if (snapshot.status !== "active" && snapshot.status !== "trialing") return;
  const account = await getDmAccount(userId);
  const creditUntil = account?.dmCreditUntil;
  const now = Date.now();
  if (!creditUntil || creditUntil.getTime() <= now) return;
  if (snapshot.renewsAt.getTime() >= creditUntil.getTime()) return;
  const until = new Date(snapshot.renewsAt.getTime() + (creditUntil.getTime() - now));
  await provider.deferBilling(snapshot.subscriptionId, until);
  await syncCustomer(provider, customerId);
}

// A subscription event: link the customer to the Libby user the checkout was
// for (the first link wins), store the subscription, and for a new one start
// billing after any credit.
async function applySubscriptionEvent(
  provider: BillingProvider,
  customerId: string,
  userId: string | null,
  created: boolean,
): Promise<void> {
  if (userId) await setBillingCustomer(userId, customerId);
  const snapshot = await syncCustomer(provider, customerId);
  if (created && userId) await startBillingAfterCredit(provider, userId, customerId, snapshot);
}

// The return from a subscription checkout: store the subscription now rather
// than wait for the webhook, but only for a checkout Libby opened for this
// user. False while the provider is still setting the subscription up.
export async function completeSubscriptionCheckout(
  provider: BillingProvider,
  userId: string,
  checkoutId: string,
): Promise<boolean> {
  const checkout = await provider.getCheckout(checkoutId);
  if (checkout.kind !== "subscription" || checkout.userId !== userId || !checkout.customerId) {
    return false;
  }
  if (!checkout.subscriptionId) return false;
  await applySubscriptionEvent(provider, checkout.customerId, userId, true);
  return true;
}

// After credit is given, moves a live subscription's next charge to the new
// credit date. Taking credit back leaves the charge where it is: Libby can't
// tell which part of the wait was paid for, so an admin moves it in the
// provider's dashboard if they mean to. A past_due subscription can't be
// changed until its payment is settled.
async function keepBillingInStep(provider: BillingProvider, change: DmCreditChange): Promise<void> {
  if (!change.applied || !change.billingSubscriptionId || !change.creditUntil) return;
  if (!LIVE.includes(change.subscriptionStatus) || change.subscriptionStatus === "past_due") return;
  await provider.deferBilling(change.billingSubscriptionId, change.creditUntil);
}

export async function applySponsorship(
  provider: BillingProvider,
  checkoutId: string,
  sponsorship: Sponsorship,
): Promise<DmCreditChange> {
  const change = await grantDmCredit({
    userId: sponsorship.dmUserId,
    months: sponsorship.months,
    source: "sponsor",
    actorUserId: sponsorship.sponsorUserId,
    campaignId: sponsorship.campaignId,
    checkoutId,
  });
  await keepBillingInStep(provider, change);
  return change;
}

// The return from a sponsorship checkout: credit the DM now if the payment
// went through. The webhook does the same, and whichever comes second
// changes nothing.
export async function completeSponsorshipCheckout(
  provider: BillingProvider,
  userId: string,
  checkoutId: string,
): Promise<Sponsorship | null> {
  const checkout = await provider.getCheckout(checkoutId);
  const sponsorship = checkout.paidSponsorship;
  if (!sponsorship || sponsorship.sponsorUserId !== userId) return null;
  await applySponsorship(provider, checkout.id, sponsorship);
  return sponsorship;
}

// Admin grants. Billing may be off (self-hosted), when credit is only a date.
export async function adminGrantCredit(
  provider: BillingProvider | null,
  userId: string,
  months: number,
  adminId: string,
): Promise<DmCreditChange> {
  const change = await grantDmCredit({ userId, months, source: "admin", actorUserId: adminId });
  if (provider) await keepBillingInStep(provider, change);
  return change;
}

export async function adminRevokeCredit(userId: string, adminId: string): Promise<DmCreditChange> {
  return revokeDmCredit(userId, adminId);
}

export interface WebhookResult {
  status: number;
  body: string;
}

// A webhook delivery: verify, claim the event once, act on it, mark it done.
// A failure answers 500 so the provider retries; the claim lets the retry in.
export async function handleBillingWebhook(
  provider: BillingProvider,
  rawBody: string,
  headers: Headers,
): Promise<WebhookResult> {
  let event;
  try {
    event = provider.parseWebhook(rawBody, headers);
  } catch (error) {
    if (error instanceof WebhookSignatureError) return { status: 400, body: error.message };
    throw error;
  }
  if (event.kind === "ignored") return { status: 200, body: "ignored" };
  if (
    !(await claimBillingEvent({ id: event.id, type: event.type, customerId: event.customerId }))
  ) {
    return { status: 200, body: "already handled" };
  }
  try {
    if (event.kind === "subscription") {
      await applySubscriptionEvent(provider, event.customerId, event.userId, event.created);
    } else {
      await applySponsorship(provider, event.checkoutId, event.sponsorship);
    }
  } catch (error) {
    console.error(`Billing webhook ${event.id} (${event.type}) failed:`, error);
    return { status: 500, body: "failed" };
  }
  await markBillingEventProcessed(event.id);
  return { status: 200, body: "ok" };
}
