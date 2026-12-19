import { createHmac, timingSafeEqual } from "node:crypto";
import type { SubscriptionSnapshot, SubscriptionStatus } from "@rainbot/db";
import {
  WebhookSignatureError,
  type BillingEvent,
  type BillingPrice,
  type BillingProvider,
  type CheckoutSummary,
  type ClientCheckout,
  type Sponsorship,
} from "./provider.ts";

// Paddle Billing over its REST API with fetch (no SDK). Paddle is the
// merchant of record: it works out, charges and shows tax at checkout, so
// Libby only shows the price before tax.

export interface PaddleConfig {
  environment: "sandbox" | "production";
  apiKey: string;
  // Paddle.js's client-side token; safe to send to the browser.
  clientToken: string;
  // The notification destination's secret key. It also signs Libby's
  // checkout custom data.
  webhookSecret: string;
  // The recurring price a DM subscribes to.
  priceId: string;
  // A one-time price for one month of DM credit; players buy it by the month.
  sponsorPriceId: string | null;
  apiBase: string;
}

export const PADDLE_API_BASES = {
  sandbox: "https://sandbox-api.paddle.com",
  production: "https://api.paddle.com",
} as const;

// Paddle's SDKs reject a signature more than 5 seconds old. Libby allows five
// minutes, for clock skew and slow retries; replays are harmless because
// every event is handled once (billing_events) and grants are keyed by
// transaction.
const SIGNATURE_TOLERANCE_SECONDS = 300;
const PRICE_CACHE_MS = 10 * 60 * 1000;

// Paddle's statuses, reduced to Libby's. A paused subscription bills nothing,
// so it gives no access, the same as a canceled one.
export function mapPaddleStatus(status: string): SubscriptionStatus {
  switch (status) {
    case "active":
    case "trialing":
    case "past_due":
      return status;
    default:
      return "canceled";
  }
}

const STATUS_PREFERENCE: SubscriptionStatus[] = ["active", "trialing", "past_due"];

export interface PaddleSubscription {
  id: string;
  status: string;
  customer_id: string;
  created_at: string;
  next_billed_at?: string | null;
  canceled_at?: string | null;
  paused_at?: string | null;
  scheduled_change?: { action: string; effective_at: string } | null;
  custom_data?: Record<string, unknown> | null;
}

function date(value: string | null | undefined): Date | null {
  return value ? new Date(value) : null;
}

// The one subscription a customer is shown with: one that gives access if
// any does, else the newest.
export function snapshotFromSubscriptions(
  subscriptions: PaddleSubscription[],
  fetchedAt: Date,
): SubscriptionSnapshot {
  const rank = (sub: PaddleSubscription) => {
    const index = STATUS_PREFERENCE.indexOf(mapPaddleStatus(sub.status));
    return index === -1 ? STATUS_PREFERENCE.length : index;
  };
  const sub = subscriptions.toSorted(
    (a, b) => rank(a) - rank(b) || Date.parse(b.created_at) - Date.parse(a.created_at),
  )[0];
  if (!sub) {
    return {
      subscriptionId: null,
      status: "none",
      renewsAt: null,
      cancelsAtPeriodEnd: false,
      fetchedAt,
    };
  }
  const status = mapPaddleStatus(sub.status);
  // A scheduled cancel or pause ends access on its date; otherwise the
  // subscription runs to its next charge.
  const ending =
    sub.scheduled_change && ["cancel", "pause"].includes(sub.scheduled_change.action)
      ? date(sub.scheduled_change.effective_at)
      : null;
  return {
    subscriptionId: sub.id,
    status,
    renewsAt:
      status === "canceled"
        ? (date(sub.canceled_at) ?? date(sub.paused_at))
        : (ending ?? date(sub.next_billed_at)),
    cancelsAtPeriodEnd: status !== "canceled" && !!ending,
    fetchedAt,
  };
}

// Verifies a Paddle-Signature header, `ts=<unix>;h1=<hex>`, where h1 is the
// HMAC-SHA256 of `${ts}:${rawBody}` keyed with the destination's secret.
// During a secret rotation the header carries more than one h1.
export function verifyPaddleSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  now = Date.now(),
): void {
  if (!header) throw new WebhookSignatureError("Missing Paddle-Signature header");
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(";")) {
    const [key, value] = part.split("=", 2);
    if (key === "ts") timestamp = Number(value);
    if (key === "h1" && value) signatures.push(value);
  }
  if (timestamp === null || !Number.isFinite(timestamp) || signatures.length === 0) {
    throw new WebhookSignatureError("Malformed Paddle-Signature header");
  }
  if (Math.abs(now / 1000 - timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
    throw new WebhookSignatureError("Paddle-Signature timestamp is outside the tolerance");
  }
  const expected = createHmac("sha256", secret).update(`${timestamp}:${rawBody}`).digest();
  const matches = signatures.some((signature) => {
    const given = Buffer.from(signature, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matches) throw new WebhookSignatureError("Paddle-Signature does not match");
}

// Checkout custom data comes back from the browser, so Libby signs it: only
// a checkout Libby opened can claim to be for a given user or DM.
type LibbyData =
  | { kind: "subscription"; userId: string }
  | { kind: "sponsorship"; dmUserId: string; sponsorUserId: string; campaignId: string };

function fieldsOf(data: LibbyData): string[] {
  return data.kind === "subscription"
    ? ["subscription", data.userId]
    : ["sponsorship", data.dmUserId, data.sponsorUserId, data.campaignId];
}

function sign(secret: string, data: LibbyData): string {
  return createHmac("sha256", `libby-checkout:${secret}`)
    .update(fieldsOf(data).join("\n"))
    .digest("hex");
}

export function signedCustomData(secret: string, data: LibbyData): Record<string, string> {
  const base: Record<string, string> =
    data.kind === "subscription"
      ? { libby_kind: "subscription", libby_user_id: data.userId }
      : {
          libby_kind: "sponsorship",
          libby_dm_user_id: data.dmUserId,
          libby_sponsor_user_id: data.sponsorUserId,
          libby_campaign_id: data.campaignId,
        };
  return { ...base, libby_sig: sign(secret, data) };
}

export function readCustomData(
  secret: string,
  custom: Record<string, unknown> | null | undefined,
): LibbyData | null {
  if (!custom) return null;
  const text = (key: string) => (typeof custom[key] === "string" ? (custom[key] as string) : "");
  let data: LibbyData;
  if (text("libby_kind") === "subscription" && text("libby_user_id")) {
    data = { kind: "subscription", userId: text("libby_user_id") };
  } else if (
    text("libby_kind") === "sponsorship" &&
    text("libby_dm_user_id") &&
    text("libby_sponsor_user_id") &&
    text("libby_campaign_id")
  ) {
    data = {
      kind: "sponsorship",
      dmUserId: text("libby_dm_user_id"),
      sponsorUserId: text("libby_sponsor_user_id"),
      campaignId: text("libby_campaign_id"),
    };
  } else {
    return null;
  }
  const given = Buffer.from(text("libby_sig"), "hex");
  const expected = Buffer.from(sign(secret, data), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected) ? data : null;
}

export interface PaddleTransaction {
  id: string;
  status: string;
  customer_id: string | null;
  subscription_id: string | null;
  custom_data?: Record<string, unknown> | null;
  items?: { price?: { id?: string } | null; price_id?: string; quantity: number }[];
}

const PAID = new Set(["paid", "completed"]);

export function summarizeTransaction(
  txn: PaddleTransaction,
  secret: string,
  sponsorPriceId: string | null,
): CheckoutSummary {
  const data = readCustomData(secret, txn.custom_data);
  let paidSponsorship: Sponsorship | null = null;
  if (data?.kind === "sponsorship" && PAID.has(txn.status) && sponsorPriceId) {
    // Months are what was paid for, not what the page asked for.
    const months = (txn.items ?? [])
      .filter((item) => (item.price?.id ?? item.price_id) === sponsorPriceId)
      .reduce((sum, item) => sum + item.quantity, 0);
    if (months > 0) {
      paidSponsorship = {
        dmUserId: data.dmUserId,
        sponsorUserId: data.sponsorUserId,
        campaignId: data.campaignId,
        months,
      };
    }
  }
  return {
    id: txn.id,
    customerId: txn.customer_id,
    userId: data ? (data.kind === "subscription" ? data.userId : data.sponsorUserId) : null,
    kind: data?.kind ?? null,
    subscriptionId: txn.subscription_id,
    paidSponsorship,
  };
}

// Paddle's events, reduced to what Libby does about them: any subscription
// event re-reads the customer's subscription, and a completed transaction
// either credits a sponsorship or links a new subscriber's customer.
export function toBillingEvent(
  event: { event_id: string; event_type: string; data: Record<string, unknown> },
  secret: string,
  sponsorPriceId: string | null,
): BillingEvent {
  const base = { id: event.event_id, type: event.event_type };
  const data = event.data;
  const customerId = typeof data.customer_id === "string" ? data.customer_id : null;
  if (event.event_type.startsWith("subscription.") && customerId) {
    const custom = readCustomData(secret, data.custom_data as Record<string, unknown> | null);
    return {
      ...base,
      kind: "subscription",
      customerId,
      userId: custom?.kind === "subscription" ? custom.userId : null,
      created: event.event_type === "subscription.created",
    };
  }
  if (event.event_type === "transaction.completed") {
    const summary = summarizeTransaction(
      data as unknown as PaddleTransaction,
      secret,
      sponsorPriceId,
    );
    if (summary.paidSponsorship) {
      return {
        ...base,
        kind: "sponsorship",
        customerId,
        checkoutId: summary.id,
        sponsorship: summary.paidSponsorship,
      };
    }
    if (summary.kind === "subscription" && customerId) {
      return { ...base, kind: "subscription", customerId, userId: summary.userId, created: false };
    }
  }
  return { ...base, kind: "ignored", customerId };
}

export class PaddleBilling implements BillingProvider {
  readonly name = "paddle";
  readonly sponsorshipsEnabled: boolean;
  #config: PaddleConfig;
  #fetch: typeof fetch;
  #prices: { at: number; value: Awaited<ReturnType<BillingProvider["getPrices"]>> } | null = null;

  constructor(config: PaddleConfig, fetchImpl: typeof fetch = fetch) {
    this.#config = config;
    this.#fetch = fetchImpl;
    this.sponsorshipsEnabled = !!config.sponsorPriceId;
  }

  async #request<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> {
    const response = await this.#fetch(new URL(path, this.#config.apiBase), {
      method,
      headers: {
        Authorization: `Bearer ${this.#config.apiKey}`,
        "Paddle-Version": "1",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const parsed = (await response.json().catch(() => null)) as {
      data?: T;
      error?: { code?: string; detail?: string };
    } | null;
    if (!response.ok || !parsed || parsed.data === undefined) {
      const reason = parsed?.error
        ? `${parsed.error.code}: ${parsed.error.detail}`
        : `HTTP ${response.status}`;
      throw new Error(`Paddle ${method} ${path} failed: ${reason}`);
    }
    return parsed.data;
  }

  async #price(id: string): Promise<BillingPrice> {
    const price = await this.#request<{
      unit_price: { amount: string; currency_code: string };
      billing_cycle: { interval: string; frequency: number } | null;
    }>("GET", `/prices/${encodeURIComponent(id)}`);
    const amount = Number.parseInt(price.unit_price.amount, 10);
    return {
      amount: Number.isFinite(amount) ? amount : null,
      currency: price.unit_price.currency_code,
      interval: price.billing_cycle?.interval ?? null,
      intervalCount: price.billing_cycle?.frequency ?? 1,
    };
  }

  async getPrices() {
    if (this.#prices && Date.now() - this.#prices.at < PRICE_CACHE_MS) return this.#prices.value;
    const [subscription, sponsorMonth] = await Promise.all([
      this.#price(this.#config.priceId),
      this.#config.sponsorPriceId ? this.#price(this.#config.sponsorPriceId) : null,
    ]);
    const value = { subscription, sponsorMonth };
    // A sponsored month is meant to cost the same as a subscribed one.
    if (
      sponsorMonth &&
      (sponsorMonth.amount !== subscription.amount ||
        sponsorMonth.currency !== subscription.currency)
    ) {
      console.warn(
        `PADDLE_SPONSOR_PRICE_ID (${sponsorMonth.amount} ${sponsorMonth.currency}) doesn't match PADDLE_PRICE_ID (${subscription.amount} ${subscription.currency}); sponsors pay the sponsor price.`,
      );
    }
    this.#prices = { at: Date.now(), value };
    return value;
  }

  #checkout(
    items: ClientCheckout["items"],
    customerId: string | null,
    data: LibbyData,
  ): ClientCheckout {
    return {
      provider: "paddle",
      environment: this.#config.environment,
      token: this.#config.clientToken,
      items,
      customerId,
      customData: signedCustomData(this.#config.webhookSecret, data),
    };
  }

  createSubscriptionCheckout(input: { userId: string; customerId: string | null }): ClientCheckout {
    return this.#checkout([{ priceId: this.#config.priceId, quantity: 1 }], input.customerId, {
      kind: "subscription",
      userId: input.userId,
    });
  }

  createSponsorshipCheckout(input: {
    customerId: string | null;
    sponsorship: Sponsorship;
  }): ClientCheckout {
    if (!this.#config.sponsorPriceId) throw new Error("Sponsorships are not configured");
    const { sponsorship } = input;
    return this.#checkout(
      [{ priceId: this.#config.sponsorPriceId, quantity: sponsorship.months }],
      input.customerId,
      {
        kind: "sponsorship",
        dmUserId: sponsorship.dmUserId,
        sponsorUserId: sponsorship.sponsorUserId,
        campaignId: sponsorship.campaignId,
      },
    );
  }

  async createPortal(input: {
    customerId: string;
    subscriptionId: string | null;
  }): Promise<string> {
    const session = await this.#request<{ urls: { general: { overview: string } } }>(
      "POST",
      `/customers/${encodeURIComponent(input.customerId)}/portal-sessions`,
      input.subscriptionId ? { subscription_ids: [input.subscriptionId] } : {},
    );
    return session.urls.general.overview;
  }

  async getCheckout(checkoutId: string): Promise<CheckoutSummary> {
    const txn = await this.#request<PaddleTransaction>(
      "GET",
      `/transactions/${encodeURIComponent(checkoutId)}`,
    );
    return summarizeTransaction(txn, this.#config.webhookSecret, this.#config.sponsorPriceId);
  }

  async getSubscription(customerId: string): Promise<SubscriptionSnapshot> {
    const fetchedAt = new Date();
    const query = new URLSearchParams({ customer_id: customerId, per_page: "50" });
    const subscriptions = await this.#request<PaddleSubscription[]>(
      "GET",
      `/subscriptions?${query}`,
    );
    return snapshotFromSubscriptions(subscriptions, fetchedAt);
  }

  // Paddle moves the next charge with `next_billed_at`, and `do_not_bill`
  // makes the move free. It refuses a date under 30 minutes away and any
  // change to a past_due subscription.
  async deferBilling(subscriptionId: string, until: Date): Promise<void> {
    await this.#request("PATCH", `/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      next_billed_at: until.toISOString(),
      proration_billing_mode: "do_not_bill",
    });
  }

  parseWebhook(rawBody: string, headers: Headers): BillingEvent {
    verifyPaddleSignature(rawBody, headers.get("paddle-signature"), this.#config.webhookSecret);
    let event: unknown;
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw new WebhookSignatureError("Webhook body is not JSON");
    }
    const parsed = event as { event_id?: unknown; event_type?: unknown; data?: unknown };
    if (
      typeof parsed.event_id !== "string" ||
      typeof parsed.event_type !== "string" ||
      !parsed.data ||
      typeof parsed.data !== "object"
    ) {
      throw new WebhookSignatureError("Webhook body is not a Paddle event");
    }
    return toBillingEvent(
      parsed as Parameters<typeof toBillingEvent>[0],
      this.#config.webhookSecret,
      this.#config.sponsorPriceId,
    );
  }
}
