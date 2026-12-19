import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DmCreditChange, SubscriptionSnapshot } from "@rainbot/db";
import { WebhookSignatureError, type BillingEvent, type BillingProvider } from "./provider.ts";

// The database is replaced: these check what the flows ask of it and of the
// provider. The SQL (credit stacking, snapshot ordering) runs in @rainbot/db.
const db = vi.hoisted(() => ({
  DM_SUBSCRIPTION_STATUSES: ["active", "trialing", "past_due"],
  claimed: new Set<string>(),
  claimBillingEvent: vi.fn(),
  markBillingEventProcessed: vi.fn(async () => {}),
  applySubscriptionSnapshot: vi.fn(async () => "user-1"),
  grantDmCredit: vi.fn(),
  revokeDmCredit: vi.fn(),
  getDmAccount: vi.fn(),
  setBillingCustomer: vi.fn(async (_userId: string, customerId: string) => customerId),
}));
vi.mock("@rainbot/db", () => db);

const {
  adminGrantCredit,
  adminRevokeCredit,
  completeSponsorshipCheckout,
  completeSubscriptionCheckout,
  handleBillingWebhook,
  startSubscriptionCheckout,
} = await import("./service.ts");

const snapshot: SubscriptionSnapshot = {
  subscriptionId: "sub_1",
  status: "active",
  renewsAt: new Date("2027-01-18T00:00:00Z"),
  cancelsAtPeriodEnd: false,
  fetchedAt: new Date("2026-12-18T00:00:00Z"),
};

const sponsorship = { dmUserId: "dm-1", sponsorUserId: "player-1", campaignId: "c-1", months: 2 };

function fakeProvider(
  event?: BillingEvent,
): BillingProvider & { [key: string]: ReturnType<typeof vi.fn> } {
  return {
    name: "fake",
    sponsorshipsEnabled: true,
    getPrices: vi.fn(),
    createSubscriptionCheckout: vi.fn((input) => ({ kind: "subscription", ...input })),
    createSponsorshipCheckout: vi.fn((input) => ({ kind: "sponsorship", ...input })),
    createPortal: vi.fn(async () => "https://portal.test"),
    getCheckout: vi.fn(async () => ({
      id: "txn_1",
      customerId: "ctm_2",
      userId: "player-1",
      kind: "sponsorship",
      subscriptionId: null,
      paidSponsorship: sponsorship,
    })),
    getSubscription: vi.fn(async () => snapshot),
    deferBilling: vi.fn(async () => {}),
    parseWebhook: vi.fn(() => {
      if (!event) throw new WebhookSignatureError("bad signature");
      return event;
    }),
  } as unknown as BillingProvider & { [key: string]: ReturnType<typeof vi.fn> };
}

function change(overrides: Partial<DmCreditChange> = {}): DmCreditChange {
  return {
    applied: true,
    creditUntil: new Date("2027-03-18T00:00:00Z"),
    billingSubscriptionId: null,
    subscriptionStatus: "none",
    ...overrides,
  };
}

function account(overrides: Record<string, unknown> = {}) {
  return { userId: "user-1", billingCustomerId: "cus_1", dmCreditUntil: null, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.claimed.clear();
  db.claimBillingEvent.mockImplementation(async ({ id }: { id: string }) => {
    if (db.claimed.has(id)) return false;
    db.claimed.add(id);
    return true;
  });
  db.grantDmCredit.mockResolvedValue(change());
  db.getDmAccount.mockResolvedValue(account());
});

describe("handleBillingWebhook", () => {
  const headers = new Headers();

  it("answers 400 to a bad signature and touches nothing", async () => {
    const result = await handleBillingWebhook(fakeProvider(), "{}", headers);
    expect(result.status).toBe(400);
    expect(db.claimBillingEvent).not.toHaveBeenCalled();
  });

  it("syncs a subscription once, however often the event is delivered", async () => {
    const provider = fakeProvider({
      id: "evt_1",
      type: "subscription.updated",
      kind: "subscription",
      customerId: "cus_1",
      userId: null,
      created: false,
    });

    const first = await handleBillingWebhook(provider, "{}", headers);
    const again = await handleBillingWebhook(provider, "{}", headers);

    expect(first).toEqual({ status: 200, body: "ok" });
    expect(again).toEqual({ status: 200, body: "already handled" });
    expect(provider.getSubscription).toHaveBeenCalledOnce();
    expect(db.applySubscriptionSnapshot).toHaveBeenCalledWith("cus_1", snapshot);
    expect(db.markBillingEventProcessed).toHaveBeenCalledOnce();
  });

  it("answers 500 and leaves the event unprocessed when syncing fails, so the retry runs", async () => {
    const provider = fakeProvider({
      id: "evt_2",
      type: "subscription.updated",
      kind: "subscription",
      customerId: "cus_1",
      userId: null,
      created: false,
    });
    vi.mocked(provider.getSubscription).mockRejectedValueOnce(new Error("Paddle is down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await handleBillingWebhook(provider, "{}", headers)).status).toBe(500);
    expect(db.markBillingEventProcessed).not.toHaveBeenCalled();
  });

  it("credits a sponsorship keyed by its checkout", async () => {
    const provider = fakeProvider({
      id: "evt_3",
      type: "transaction.completed",
      kind: "sponsorship",
      customerId: "cus_2",
      checkoutId: "txn_9",
      sponsorship,
    });

    await handleBillingWebhook(provider, "{}", headers);

    expect(db.grantDmCredit).toHaveBeenCalledWith({
      userId: "dm-1",
      months: 2,
      source: "sponsor",
      actorUserId: "player-1",
      campaignId: "c-1",
      checkoutId: "txn_9",
    });
  });

  it("acknowledges events Libby ignores without claiming them", async () => {
    const provider = fakeProvider({
      id: "evt_4",
      type: "customer.created",
      kind: "ignored",
      customerId: null,
    });
    expect(await handleBillingWebhook(provider, "{}", headers)).toEqual({
      status: 200,
      body: "ignored",
    });
    expect(db.claimBillingEvent).not.toHaveBeenCalled();
  });
});

describe("credit and a live subscription", () => {
  it("moves a subscriber's next charge to the end of their new credit", async () => {
    const provider = fakeProvider();
    db.grantDmCredit.mockResolvedValue(
      change({ billingSubscriptionId: "sub_1", subscriptionStatus: "active" }),
    );

    await adminGrantCredit(provider, "dm-1", 3, "admin-1");

    expect(provider.deferBilling).toHaveBeenCalledWith("sub_1", new Date("2027-03-18T00:00:00Z"));
  });

  it("leaves the provider alone for a DM without a live subscription, or when billing is off", async () => {
    const provider = fakeProvider();
    db.grantDmCredit.mockResolvedValue(
      change({ billingSubscriptionId: "sub_1", subscriptionStatus: "canceled" }),
    );
    await adminGrantCredit(provider, "dm-1", 3, "admin-1");
    await adminGrantCredit(null, "dm-1", 3, "admin-1");
    expect(provider.deferBilling).not.toHaveBeenCalled();
  });

  it("doesn't defer twice for a sponsorship already applied", async () => {
    const provider = fakeProvider();
    db.grantDmCredit.mockResolvedValue(
      change({ applied: false, billingSubscriptionId: "sub_1", subscriptionStatus: "active" }),
    );
    await completeSponsorshipCheckout(provider, "player-1", "txn_1");
    expect(provider.deferBilling).not.toHaveBeenCalled();
  });

  it("can't move the charge of a past_due subscription, so leaves it for the provider's retries", async () => {
    const provider = fakeProvider();
    db.grantDmCredit.mockResolvedValue(
      change({ billingSubscriptionId: "sub_1", subscriptionStatus: "past_due" }),
    );
    await adminGrantCredit(provider, "dm-1", 1, "admin-1");
    expect(provider.deferBilling).not.toHaveBeenCalled();
  });

  it("leaves the next charge alone when credit is taken back", async () => {
    db.revokeDmCredit.mockResolvedValue(
      change({ creditUntil: null, billingSubscriptionId: "sub_1", subscriptionStatus: "active" }),
    );
    expect((await adminRevokeCredit("dm-1", "admin-1")).applied).toBe(true);
  });
});

describe("checkout returns", () => {
  const subscribed = {
    id: "txn_1",
    customerId: "ctm_1",
    userId: "user-1",
    kind: "subscription" as const,
    subscriptionId: "sub_1",
    paidSponsorship: null,
  };

  it("stores a subscription only for the user Libby opened the checkout for", async () => {
    const provider = fakeProvider();
    vi.mocked(provider.getCheckout).mockResolvedValue(subscribed);
    expect(await completeSubscriptionCheckout(provider, "user-1", "txn_1")).toBe(true);
    expect(db.setBillingCustomer).toHaveBeenCalledWith("user-1", "ctm_1");
    expect(db.applySubscriptionSnapshot).toHaveBeenCalledOnce();

    expect(await completeSubscriptionCheckout(provider, "someone-else", "txn_1")).toBe(false);
    vi.mocked(provider.getCheckout).mockResolvedValue({ ...subscribed, userId: null, kind: null });
    expect(await completeSubscriptionCheckout(provider, "user-1", "txn_1")).toBe(false);
    expect(db.applySubscriptionSnapshot).toHaveBeenCalledOnce();
  });

  it("waits while Paddle is still making the subscription", async () => {
    const provider = fakeProvider();
    vi.mocked(provider.getCheckout).mockResolvedValue({ ...subscribed, subscriptionId: null });
    expect(await completeSubscriptionCheckout(provider, "user-1", "txn_1")).toBe(false);
    expect(db.applySubscriptionSnapshot).not.toHaveBeenCalled();
  });

  it("starts a new subscriber's paid month after the credit they hold, once", async () => {
    const provider = fakeProvider();
    vi.mocked(provider.getCheckout).mockResolvedValue(subscribed);
    const now = Date.now();
    const creditUntil = new Date(now + 40 * 86_400_000);
    const renewsAt = new Date(now + 30 * 86_400_000);
    db.getDmAccount.mockResolvedValue(account({ dmCreditUntil: creditUntil }));
    vi.mocked(provider.getSubscription).mockResolvedValueOnce({ ...snapshot, renewsAt });

    await completeSubscriptionCheckout(provider, "user-1", "txn_1");

    expect(provider.deferBilling).toHaveBeenCalledOnce();
    const [subscriptionId, until] = vi.mocked(provider.deferBilling).mock.calls[0]!;
    expect(subscriptionId).toBe("sub_1");
    // The paid month runs after the 40 days of credit: about 70 days out.
    expect(Math.round(((until as Date).getTime() - now) / 86_400_000)).toBe(70);

    // Once the charge is past the credit, a second sync (the webhook) leaves it.
    vi.mocked(provider.getSubscription).mockResolvedValueOnce({
      ...snapshot,
      renewsAt: until as Date,
    });
    await completeSubscriptionCheckout(provider, "user-1", "txn_1");
    expect(provider.deferBilling).toHaveBeenCalledOnce();
  });

  it("links the customer named by a signed subscription event", async () => {
    const provider = fakeProvider({
      id: "evt_7",
      type: "subscription.created",
      kind: "subscription",
      customerId: "ctm_1",
      userId: "user-1",
      created: true,
    });
    await handleBillingWebhook(provider, "{}", new Headers());
    expect(db.setBillingCustomer).toHaveBeenCalledWith("user-1", "ctm_1");
    expect(db.applySubscriptionSnapshot).toHaveBeenCalledWith("ctm_1", snapshot);
  });

  it("credits a sponsorship only for the member who paid for it", async () => {
    const provider = fakeProvider();
    expect(await completeSponsorshipCheckout(provider, "someone-else", "txn_1")).toBeNull();
    expect(db.grantDmCredit).not.toHaveBeenCalled();
    expect(await completeSponsorshipCheckout(provider, "player-1", "txn_1")).toEqual(sponsorship);
    expect(db.grantDmCredit).toHaveBeenCalledOnce();
  });

  it("opens checkout as the customer a returning DM already is", async () => {
    const provider = fakeProvider();
    const checkout = await startSubscriptionCheckout(provider, {
      id: "user-1",
      username: "Morgan",
    });
    expect(provider.createSubscriptionCheckout).toHaveBeenCalledWith({
      userId: "user-1",
      customerId: "cus_1",
    });
    expect(checkout).toBeTruthy();
  });
});
