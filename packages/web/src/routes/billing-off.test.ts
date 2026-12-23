import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DmAccount } from "@rainbot/db";
import { CAMPAIGN, DM, PLAYER, resetAccess } from "../test/campaign-access.ts";
import { outcome, routeEvent } from "../test/route.ts";

// Without the PADDLE_* variables billing is off, and every page works as it
// did before billing: no price, subscribe button, account page or
// sponsorship anywhere, and opening a campaign is for admins and DMs an
// admin gave access. (Trial counting and pausing are off in @rainbot/db; see
// "with billing off" in billing.db.test.ts.)

vi.mock("$lib/server/billing", () => ({ billing: null }));
vi.mock("$lib/server/env", () => ({ DEV_LOGIN: false, BILLING_CONFIG: null }));

const account = vi.hoisted(() => ({ hasDmAccess: false }));

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../test/campaign-access.ts");
  return {
    ...actual,
    ...accessQueries,
    isAdmin: vi.fn(async () => false),
    countOpenSessionProblems: vi.fn(async () => 0),
    getCampaignsForUser: vi.fn(async () => []),
    getCampaignSessionStats: vi.fn(async () => new Map()),
    canCreateCampaigns: vi.fn(async () => account.hasDmAccess),
    getDmAccount: vi.fn(
      async (userId: string): Promise<DmAccount> => ({
        userId,
        isAdmin: false,
        dmFreeAccessSince: account.hasDmAccess ? new Date() : null,
        dmCreditUntil: null,
        subscriptionStatus: "none",
        subscriptionRenewsAt: null,
        subscriptionCancelsAtPeriodEnd: false,
        billingCustomerId: null,
        billingSubscriptionId: null,
        hasDmAccess: account.hasDmAccess,
        lastSeenAt: new Date(),
        dmCampaignCount: 0,
        // Billing off: dmTrialSessions() is 0 whatever DM_TRIAL_SESSIONS says.
        trial: { limit: 0, used: 0, remaining: 0 },
      }),
    ),
    listDmSponsorships: vi.fn(async () => []),
  };
});

const layout = await import("./+layout.server.ts");
const home = await import("./+page.server.ts");
const runAGame = await import("./run-a-game/+page.server.ts");
const accountPage = await import("./account/+page.server.ts");
const portal = await import("./account/billing-portal/+server.ts");
const newCampaign = await import("./campaigns/new/+page.server.ts");
const sponsor = await import("./campaigns/[id]/sponsor/+page.server.ts");
const webhook = await import("./billing/webhook/+server.ts");

beforeEach(() => {
  resetAccess();
  account.hasDmAccess = false;
});

describe("with billing off", () => {
  it("doesn't link the account page from the header", async () => {
    const result = await outcome(() =>
      layout.load(routeEvent(layout.load, { user: PLAYER }) as never),
    );
    expect(result).toMatchObject({ kind: "ok", value: { billingEnabled: false } });
  });

  it("tells someone who isn't a DM to ask for an invite, with no Run a game", async () => {
    const result = await outcome(() => home.load(routeEvent(home.load, { user: PLAYER }) as never));
    expect(result).toMatchObject({
      kind: "ok",
      value: { billingEnabled: false, canCreate: false, hasDmAccess: false, campaigns: [] },
    });
  });

  it("offers a DM an admin let in a new campaign", async () => {
    account.hasDmAccess = true;
    const result = await outcome(() => home.load(routeEvent(home.load, { user: DM }) as never));
    expect(result).toMatchObject({ kind: "ok", value: { canCreate: true, hasDmAccess: true } });
    expect(
      await outcome(() => newCampaign.load(routeEvent(newCampaign.load, { user: DM }) as never)),
    ).toMatchObject({ kind: "ok", value: { trial: null } });
  });

  it("refuses a new campaign to someone without access, without sending them to subscribe", async () => {
    const result = await outcome(() =>
      newCampaign.load(routeEvent(newCampaign.load, { user: PLAYER }) as never),
    );
    expect(result).toMatchObject({ kind: "error", status: 403 });
    expect(result).not.toMatchObject({ message: expect.stringMatching(/subscribe/i) });
  });

  it.each([
    ["Run a game", () => runAGame.load(routeEvent(runAGame.load, { user: PLAYER }) as never)],
    [
      "the account page",
      () =>
        accountPage.load(
          routeEvent(accountPage.load, { user: DM, url: "http://localhost/account" }) as never,
        ),
    ],
    ["the customer portal", () => portal.GET(routeEvent(portal.GET, { user: DM }) as never)],
    [
      "sponsoring a DM",
      () =>
        sponsor.load(
          routeEvent(sponsor.load, {
            user: PLAYER,
            params: { id: CAMPAIGN },
            url: `http://localhost/campaigns/${CAMPAIGN}/sponsor`,
          }) as never,
        ),
    ],
    [
      "the webhook",
      () =>
        webhook.POST(
          routeEvent(webhook.POST, {
            request: new Request("http://localhost/billing/webhook", {
              method: "POST",
              body: "{}",
            }),
          }) as never,
        ),
    ],
  ])("has no %s", async (_page, run) => {
    expect(await outcome(run)).toMatchObject({ kind: "error", status: 404 });
  });
});
