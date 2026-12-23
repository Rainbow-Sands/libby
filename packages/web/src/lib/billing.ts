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

// Why someone can't start a campaign while billing is on: the end of a
// sentence.
export function noAccess(refusal: CampaignRefusal): string {
  if (refusal.reason === "subscription_ended") return "your subscription has ended.";
  if (refusal.reason === "credit_ended") return "your credit has run out.";
  return "you have no subscription, credit or free sessions.";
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
// trial, a pause and why, and whether this member can sponsor the DM.
export interface CampaignStanding {
  isDm: boolean;
  dmName: string | null;
  canRun: boolean;
  onTrial: boolean;
  trialRemaining: number;
  trialLimit: number;
  // Why a paused campaign is paused; null while it isn't. The reason is the
  // DM's own business: anyone else gets only whether the DM renews or subscribes.
  pausedFor: Pick<CampaignRefusal, "action"> | null;
  dmPausedFor: CampaignRefusal | null;
  billingEnabled: boolean;
  canSponsor: boolean;
}

// Why an upload is refused while a campaign is paused.
export const CAMPAIGN_PAUSED_UPLOAD =
  "Libby has paused new sessions for this campaign until its DM's table is open again. Everything already here stays on the shelf.";

// Ask Libby's answer while a campaign is paused, on the web and in Discord.
export const CAMPAIGN_PAUSED_CHAT =
  "Libby has closed her reference desk for this campaign while recording is paused. Every page is still here to read, and she'll answer again once the DM's table is open.";
