import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { paddleConfigFromEnv } from "./config.ts";
import {
  PaddleBilling,
  mapPaddleStatus,
  readCustomData,
  signedCustomData,
  snapshotFromSubscriptions,
  toBillingEvent,
  verifyPaddleSignature,
  type PaddleConfig,
  type PaddleSubscription,
} from "./paddle.ts";
import { WebhookSignatureError } from "./provider.ts";

const SECRET = "pdl_ntfset_test_secret";

const config: PaddleConfig = {
  environment: "sandbox",
  apiKey: "pdl_sdbx_apikey_test",
  clientToken: "test_client_token",
  webhookSecret: SECRET,
  priceId: "pri_month",
  sponsorPriceId: "pri_sponsor",
  apiBase: "https://paddle.test",
};

function signature(body: string, ts: number, secret = SECRET): string {
  return `ts=${ts};h1=${createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex")}`;
}

// A fake Paddle API: answers `${method} ${path}` with { data }.
function fakeFetch(responses: Record<string, unknown>) {
  return vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method} ${url.pathname}`;
    const data = responses[key];
    return new Response(
      JSON.stringify(
        data === undefined
          ? { error: { code: "not_found", detail: `no fake for ${key}` } }
          : { data },
      ),
      { status: data === undefined ? 404 : 200 },
    );
  });
}

function subscription(overrides: Partial<PaddleSubscription> = {}): PaddleSubscription {
  return {
    id: "sub_1",
    status: "active",
    customer_id: "ctm_1",
    created_at: "2026-12-01T00:00:00Z",
    next_billed_at: "2027-01-01T00:00:00Z",
    scheduled_change: null,
    ...overrides,
  };
}

describe("verifyPaddleSignature", () => {
  const body = '{"event_id":"evt_1"}';
  const now = 1_797_000_000_000;
  const ts = now / 1000;

  it("accepts the HMAC of ts:body under the destination's secret", () => {
    expect(() => verifyPaddleSignature(body, signature(body, ts), SECRET, now)).not.toThrow();
  });

  it("accepts any h1 during a secret rotation", () => {
    const header = `${signature(body, ts, "old_secret")};h1=${signature(body, ts).split("h1=")[1]}`;
    expect(() => verifyPaddleSignature(body, header, SECRET, now)).not.toThrow();
  });

  it("refuses a missing, malformed, stale, altered or wrongly keyed signature", () => {
    const refuse = (header: string | null, raw = body) =>
      expect(() => verifyPaddleSignature(raw, header, SECRET, now)).toThrow(WebhookSignatureError);
    refuse(null);
    refuse("h1=abc");
    refuse(signature(body, ts - 301));
    refuse(signature(body, ts), '{"event_id":"evt_2"}');
    refuse(signature(body, ts, "another_secret"));
  });
});

describe("subscription snapshots", () => {
  const fetchedAt = new Date("2026-12-19T00:00:00Z");

  it("maps Paddle's statuses; a paused subscription gives no access", () => {
    expect(mapPaddleStatus("active")).toBe("active");
    expect(mapPaddleStatus("trialing")).toBe("trialing");
    expect(mapPaddleStatus("past_due")).toBe("past_due");
    expect(mapPaddleStatus("paused")).toBe("canceled");
    expect(mapPaddleStatus("canceled")).toBe("canceled");
  });

  it("renews on the next charge, or ends on a scheduled cancel", () => {
    expect(snapshotFromSubscriptions([subscription()], fetchedAt)).toEqual({
      subscriptionId: "sub_1",
      status: "active",
      renewsAt: new Date("2027-01-01T00:00:00Z"),
      cancelsAtPeriodEnd: false,
      fetchedAt,
    });
    const ending = snapshotFromSubscriptions(
      [
        subscription({
          scheduled_change: { action: "cancel", effective_at: "2027-01-01T00:00:00Z" },
        }),
      ],
      fetchedAt,
    );
    expect(ending).toMatchObject({
      cancelsAtPeriodEnd: true,
      renewsAt: new Date("2027-01-01T00:00:00Z"),
    });
  });

  it("prefers a subscription that gives access over a newer ended one", () => {
    const snapshot = snapshotFromSubscriptions(
      [
        subscription({
          id: "sub_new",
          status: "canceled",
          created_at: "2026-12-10T00:00:00Z",
          canceled_at: "2026-12-11T00:00:00Z",
        }),
        subscription({ id: "sub_old", status: "past_due" }),
      ],
      fetchedAt,
    );
    expect(snapshot).toMatchObject({ subscriptionId: "sub_old", status: "past_due" });
  });

  it("reads no subscriptions as none", () => {
    expect(snapshotFromSubscriptions([], fetchedAt)).toMatchObject({
      subscriptionId: null,
      status: "none",
    });
  });
});

describe("checkout custom data", () => {
  it("round-trips only what Libby signed", () => {
    const data = signedCustomData(SECRET, { kind: "subscription", userId: "42" });
    expect(readCustomData(SECRET, data)).toEqual({ kind: "subscription", userId: "42" });
    expect(readCustomData(SECRET, { ...data, libby_user_id: "43" })).toBeNull();
    expect(readCustomData("another_secret", data)).toBeNull();
    expect(readCustomData(SECRET, { libby_kind: "subscription", libby_user_id: "42" })).toBeNull();
    expect(readCustomData(SECRET, null)).toBeNull();
  });
});

function transaction(custom: Record<string, string>, priceId = "pri_sponsor") {
  return {
    event_id: "evt_3",
    event_type: "transaction.completed",
    data: {
      id: "txn_2",
      status: "completed",
      customer_id: "ctm_2",
      subscription_id: null,
      custom_data: custom,
      items: [{ price: { id: priceId }, quantity: 1 }],
    },
  };
}

describe("toBillingEvent", () => {
  const sponsorData = signedCustomData(SECRET, {
    kind: "sponsorship",
    dmUserId: "dm-1",
    sponsorUserId: "player-1",
    campaignId: "c-1",
  });

  it("re-reads the customer on any subscription event, naming the signed user", () => {
    const event = toBillingEvent(
      {
        event_id: "evt_1",
        event_type: "subscription.created",
        data: {
          ...subscription(),
          custom_data: signedCustomData(SECRET, { kind: "subscription", userId: "42" }),
        },
      },
      SECRET,
      "pri_sponsor",
    );
    expect(event).toEqual({
      id: "evt_1",
      type: "subscription.created",
      kind: "subscription",
      customerId: "ctm_1",
      userId: "42",
      created: true,
    });
    for (const type of ["subscription.updated", "subscription.canceled", "subscription.past_due"]) {
      expect(
        toBillingEvent(
          { event_id: "e", event_type: type, data: { ...subscription() } },
          SECRET,
          null,
        ),
      ).toMatchObject({ kind: "subscription", customerId: "ctm_1", userId: null, created: false });
    }
  });

  it("credits the months a completed sponsorship paid for", () => {
    const event = toBillingEvent(
      {
        event_id: "evt_2",
        event_type: "transaction.completed",
        data: {
          id: "txn_1",
          status: "completed",
          customer_id: "ctm_2",
          subscription_id: null,
          custom_data: sponsorData,
          items: [{ price: { id: "pri_sponsor" }, quantity: 3 }],
        },
      },
      SECRET,
      "pri_sponsor",
    );
    expect(event).toEqual({
      id: "evt_2",
      type: "transaction.completed",
      kind: "sponsorship",
      customerId: "ctm_2",
      checkoutId: "txn_1",
      sponsorship: { dmUserId: "dm-1", sponsorUserId: "player-1", campaignId: "c-1", months: 3 },
    });
  });

  it("ignores a transaction with altered custom data, no sponsor price, or an unknown event", () => {
    expect(
      toBillingEvent(transaction({ ...sponsorData, libby_dm_user_id: "me" }), SECRET, "pri_sponsor")
        .kind,
    ).toBe("ignored");
    expect(toBillingEvent(transaction(sponsorData, "pri_other"), SECRET, "pri_sponsor").kind).toBe(
      "ignored",
    );
    expect(
      toBillingEvent({ event_id: "e", event_type: "customer.created", data: {} }, SECRET, null)
        .kind,
    ).toBe("ignored");
  });
});

describe("PaddleBilling", () => {
  it("reads the plan and the sponsored month from Paddle's prices", async () => {
    const fetchImpl = fakeFetch({
      "GET /prices/pri_month": {
        unit_price: { amount: "1000", currency_code: "CAD" },
        billing_cycle: { interval: "month", frequency: 1 },
      },
      "GET /prices/pri_sponsor": {
        unit_price: { amount: "1000", currency_code: "CAD" },
        billing_cycle: null,
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const prices = await new PaddleBilling(config, fetchImpl).getPrices();
    expect(prices.subscription).toEqual({
      amount: 1000,
      currency: "CAD",
      interval: "month",
      intervalCount: 1,
    });
    expect(prices.sponsorMonth).toMatchObject({ amount: 1000, interval: null });
    expect(warn).not.toHaveBeenCalled();
    const [, init] = fetchImpl.mock.calls[0]!;
    expect((init!.headers as Record<string, string>).Authorization).toBe(
      "Bearer pdl_sdbx_apikey_test",
    );
    warn.mockRestore();
  });

  it("warns when a sponsored month doesn't cost what a subscribed month does", async () => {
    const fetchImpl = fakeFetch({
      "GET /prices/pri_month": {
        unit_price: { amount: "1000", currency_code: "CAD" },
        billing_cycle: { interval: "month", frequency: 1 },
      },
      "GET /prices/pri_sponsor": {
        unit_price: { amount: "800", currency_code: "CAD" },
        billing_cycle: null,
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await new PaddleBilling(config, fetchImpl).getPrices();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("doesn't match PADDLE_PRICE_ID"));
    warn.mockRestore();
  });

  it("builds overlay checkouts with signed custom data and the client token only", () => {
    const paddle = new PaddleBilling(config, fakeFetch({}));
    const checkout = paddle.createSponsorshipCheckout({
      customerId: null,
      sponsorship: { dmUserId: "dm-1", sponsorUserId: "player-1", campaignId: "c-1", months: 2 },
    });
    expect(checkout).toMatchObject({
      provider: "paddle",
      environment: "sandbox",
      token: "test_client_token",
      items: [{ priceId: "pri_sponsor", quantity: 2 }],
      customerId: null,
    });
    expect(JSON.stringify(checkout)).not.toContain(config.apiKey);
    expect(readCustomData(SECRET, checkout.customData)).toMatchObject({ dmUserId: "dm-1" });

    const subscribe = paddle.createSubscriptionCheckout({ userId: "42", customerId: "ctm_1" });
    expect(subscribe.items).toEqual([{ priceId: "pri_month", quantity: 1 }]);
    expect(subscribe.customerId).toBe("ctm_1");
  });

  it("moves the next charge with next_billed_at, billing nothing for the move", async () => {
    const fetchImpl = fakeFetch({ "PATCH /subscriptions/sub_1": subscription() });
    await new PaddleBilling(config, fetchImpl).deferBilling(
      "sub_1",
      new Date("2027-03-01T00:00:00Z"),
    );
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(JSON.parse(String(init!.body))).toEqual({
      next_billed_at: "2027-03-01T00:00:00.000Z",
      proration_billing_mode: "do_not_bill",
    });
  });

  it("opens the customer portal for the DM's subscription", async () => {
    const fetchImpl = fakeFetch({
      "POST /customers/ctm_1/portal-sessions": {
        urls: { general: { overview: "https://customer-portal.paddle.com/cpl_1" } },
      },
    });
    const url = await new PaddleBilling(config, fetchImpl).createPortal({
      customerId: "ctm_1",
      subscriptionId: "sub_1",
    });
    expect(url).toBe("https://customer-portal.paddle.com/cpl_1");
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toEqual({
      subscription_ids: ["sub_1"],
    });
  });

  it("lists a customer's subscriptions to snapshot them", async () => {
    const fetchImpl = fakeFetch({ "GET /subscriptions": [subscription()] });
    const snapshot = await new PaddleBilling(config, fetchImpl).getSubscription("ctm_1");
    expect(snapshot).toMatchObject({ subscriptionId: "sub_1", status: "active" });
    expect(new URL(String(fetchImpl.mock.calls[0]![0])).searchParams.get("customer_id")).toBe(
      "ctm_1",
    );
  });

  it("reads a checkout's transaction, trusting only signed custom data", async () => {
    const fetchImpl = fakeFetch({
      "GET /transactions/txn_1": {
        id: "txn_1",
        status: "paid",
        customer_id: "ctm_1",
        subscription_id: "sub_1",
        custom_data: signedCustomData(SECRET, { kind: "subscription", userId: "42" }),
        items: [{ price: { id: "pri_month" }, quantity: 1 }],
      },
    });
    expect(await new PaddleBilling(config, fetchImpl).getCheckout("txn_1")).toEqual({
      id: "txn_1",
      customerId: "ctm_1",
      userId: "42",
      kind: "subscription",
      subscriptionId: "sub_1",
      paidSponsorship: null,
    });
  });

  it("parses a signed webhook and refuses an unsigned one", () => {
    const paddle = new PaddleBilling(config, fakeFetch({}));
    const body = JSON.stringify({
      event_id: "evt_9",
      event_type: "subscription.past_due",
      occurred_at: "2026-12-19T00:00:00Z",
      data: subscription({ status: "past_due" }),
    });
    const headers = new Headers({
      "paddle-signature": signature(body, Math.floor(Date.now() / 1000)),
    });
    expect(paddle.parseWebhook(body, headers)).toMatchObject({
      kind: "subscription",
      customerId: "ctm_1",
    });
    expect(() => paddle.parseWebhook(body, new Headers())).toThrow(WebhookSignatureError);
  });

  it("names Paddle's error when a request fails", async () => {
    await expect(
      new PaddleBilling(config, fakeFetch({})).deferBilling("sub_x", new Date()),
    ).rejects.toThrow(/Paddle PATCH \/subscriptions\/sub_x failed: not_found/);
  });
});

describe("paddleConfigFromEnv", () => {
  const env = {
    PADDLE_API_KEY: "pdl_sdbx_apikey_abc",
    PADDLE_CLIENT_TOKEN: "test_abc",
    PADDLE_WEBHOOK_SECRET: "pdl_ntfset_abc",
    PADDLE_PRICE_ID: "pri_month",
  };

  it("is off with no variables, and the sandbox by default", () => {
    expect(paddleConfigFromEnv({})).toBeNull();
    expect(paddleConfigFromEnv(env)).toMatchObject({
      environment: "sandbox",
      apiBase: "https://sandbox-api.paddle.com",
      sponsorPriceId: null,
    });
  });

  it("uses the live API in production", () => {
    expect(
      paddleConfigFromEnv({
        ...env,
        PADDLE_ENVIRONMENT: "production",
        PADDLE_API_KEY: "pdl_live_apikey_abc",
        PADDLE_CLIENT_TOKEN: "live_abc",
      }),
    ).toMatchObject({ environment: "production", apiBase: "https://api.paddle.com" });
  });

  it("fails loudly on half a configuration or mixed sandbox and live credentials", () => {
    expect(() => paddleConfigFromEnv({ PADDLE_API_KEY: "pdl_sdbx_apikey_abc" })).toThrow(
      /half configured/,
    );
    expect(() => paddleConfigFromEnv({ ...env, PADDLE_CLIENT_TOKEN: "live_abc" })).toThrow(
      /live token/,
    );
    expect(() => paddleConfigFromEnv({ ...env, PADDLE_ENVIRONMENT: "production" })).toThrow(
      /sandbox key/,
    );
    expect(() => paddleConfigFromEnv({ ...env, PADDLE_ENVIRONMENT: "staging" })).toThrow(
      /PADDLE_ENVIRONMENT/,
    );
  });
});
