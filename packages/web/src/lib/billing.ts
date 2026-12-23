// Display helpers for DM subscriptions, credit and the trial. Safe for the
// browser: only types come from @rainbot/db.
import type { CampaignRefusal, SubscriptionStatus } from "@rainbot/db";

export interface PriceDisplay {
  amount: number | null;
  currency: string;
  interval: string | null;
  intervalCount: number;
}

// Paddle is the merchant of record: it adds tax where the buyer owes it and
// shows it at checkout, so every price Libby shows is before tax.
export const TAX_NOTE = "plus tax where applicable";

// "$10 CAD", "$12.50 CAD", "US$10": whole amounts drop the cents, and a bare
// "$" gets the currency code so it can't be mistaken for another dollar.
export function formatMoney(amount: number, currency: string): string {
  const code = currency.toUpperCase();
  const whole = amount % 100 === 0;
  const money = new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: code,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(amount / 100);
  return money.startsWith("$") ? `${money} ${code}` : money;
}

// "$10 CAD a month", "US$100 every 12 months", "$10 CAD".
export function formatPrice(price: PriceDisplay | null): string | null {
  if (!price || price.amount === null) return null;
  const money = formatMoney(price.amount, price.currency);
  if (!price.interval) return money;
  return price.intervalCount === 1
    ? `${money} a ${price.interval}`
    : `${money} every ${price.intervalCount} ${price.interval}s`;
}

export function formatDay(value: Date | string | null): string {
  if (!value) return "";
  return new Date(value).toLocaleDateString("en-CA", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

export const SUBSCRIPTION_LABELS: Record<SubscriptionStatus, string> = {
  none: "Not subscribed",
  active: "Active",
  trialing: "Active",
  past_due: "Payment overdue",
  canceled: "Ended",
};

// What a site admin ended, told to the DM whose recaps wait.
export const ACCESS_ENDED = {
  free_access_ended: "Your free access has ended",
  credit_revoked: "Your credit is no longer available",
} as const;

// Why a DM's recaps wait: "Your subscription has ended". Null when it isn't
// known.
export function whyWaiting({ reason }: CampaignRefusal, trialLimit: number): string | null {
  if (reason === null) return null;
  return {
    ...ACCESS_ENDED,
    subscription_ended: "Your subscription has ended",
    credit_ended: "Your credit has run out",
    trial_used: `You've used your ${plural(trialLimit, "free session")}`,
    not_subscribed: "You don't have a subscription yet",
  }[reason];
}

// Why a session waits, for site admins, who can end the wait with credit or
// free access: "Morgan's credit has run out." Null when it isn't known.
export function whyDmWaits({ reason }: CampaignRefusal, dmName: string | null): string | null {
  if (reason === null) return null;
  const dm = dmName ?? "The DM";
  return {
    subscription_ended: `${dm}'s subscription has ended.`,
    credit_ended: `${dm}'s credit has run out.`,
    credit_revoked: `A site admin took back ${dmName ?? "the DM"}'s credit.`,
    free_access_ended: `${dm}'s free access has ended.`,
    trial_used: `${dm} has used all their free trial sessions.`,
    not_subscribed: `${dm} doesn't have a subscription.`,
  }[reason];
}

// The end of "… wait until you", for a DM.
export function untilYou({ action }: Pick<CampaignRefusal, "action">): string {
  return action === "renew" ? "renew your subscription" : "subscribe";
}

// "Renew", "Renew your subscription" or "Subscribe", to start a sentence.
// Someone told their credit ran out is told what to renew.
export function startAgain({ reason, action }: CampaignRefusal): string {
  if (action === "subscribe") return "Subscribe";
  return reason === "subscription_ended" ? "Renew" : "Renew your subscription";
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

// "Your first session is", "Your first 3 sessions are": the start of a line
// about the trial.
export function firstSessions(count: number, detail = ""): string {
  return count === 1
    ? `Your first session${detail} is`
    : `Your first ${count} sessions${detail} are`;
}

// Where a campaign's DM stands, reduced to what the campaign page shows: the
// trial, that recaps wait and why, and whether this member can sponsor the DM.
export interface CampaignStanding {
  isDm: boolean;
  dmName: string | null;
  canRun: boolean;
  onTrial: boolean;
  trialRemaining: number;
  trialLimit: number;
  // Why new sessions wait to be written up; null while they don't. The reason is the
  // DM's own business: anyone else gets only whether the DM renews or subscribes.
  pausedFor: Pick<CampaignRefusal, "action"> | null;
  dmPausedFor: CampaignRefusal | null;
  billingEnabled: boolean;
  canSponsor: boolean;
}

// Where someone looking at a session that waits for billing can end the wait:
// its DM subscribes or renews, and a player may sponsor them.
export interface BillingWaitLink {
  href: string;
  label: string;
}

export function billingWaitLink(
  standing: CampaignStanding,
  campaignId: string,
): BillingWaitLink | null {
  if (!standing.pausedFor || !standing.billingEnabled) return null;
  if (standing.isDm) {
    const renew = standing.pausedFor.action === "renew";
    return { href: "/run-a-game", label: renew ? "Renew your subscription" : "Subscribe" };
  }
  if (!standing.canSponsor) return null;
  return {
    href: `/campaigns/${campaignId}/sponsor`,
    label: `Sponsor ${standing.dmName ?? "the DM"}'s table`,
  };
}

// Ask Libby's answer while the campaign has no active billing.
export const CAMPAIGN_PAUSED_CHAT =
  "Libby's reference desk is closed for this campaign until its DM's subscription is active. She still records every session, and every page is here to read.";
