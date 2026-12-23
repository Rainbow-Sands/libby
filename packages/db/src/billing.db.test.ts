import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applySubscriptionSnapshot,
  claimBillingEvent,
  getCampaignCreation,
  getCampaignDmState,
  getDmAccount,
  markBillingEventProcessed,
  setBillingCustomer,
  type SubscriptionSnapshot,
} from "./billing.ts";
import { revokeAdmin } from "./admin-roles.ts";
import { recordUserSignIn } from "./campaigns.ts";
import { db } from "./client.ts";
import { grantDmCredit, listDmSponsorships, revokeDmCredit, setDmFreeAccess } from "./dm-access.ts";
import {
  campaignMembers,
  campaigns,
  dmAccessGrants,
  processingRuns,
  sessions,
  users,
} from "./schema.ts";
import { failProcessingRun } from "./processing-runs.ts";
import { deleteSession } from "./session-deletion.ts";
import { listRecentDmGrants } from "./users.ts";

const DM = "100000000000000001";
const PLAYER = "100000000000000002";
const ADMIN = "100000000000000003";
const DAY = 86_400_000;
let campaignId: string;

async function canCreateCampaigns(userId: string): Promise<boolean> {
  return (await getCampaignCreation(userId, new Set())).allowed;
}

let sessionCount = 0;

async function addSession(status: "recording" | "done" | "failed" | "transcribing") {
  await db.insert(sessions).values({
    id: `billing-${++sessionCount}`,
    campaignId,
    channelId: "c",
    sessionDir: "/media/x",
    status,
    // Libby ran AI on it.
    billingBasis: "access",
  });
}

// Every session's only run, finished then.
async function finished(at: Date) {
  const all = await db.select({ sessionId: sessions.id }).from(sessions);
  await db.delete(processingRuns);
  await db.insert(processingRuns).values(
    all.map(({ sessionId }) => ({
      id: randomUUID(),
      sessionId,
      kind: "recording" as const,
      status: "done" as const,
      finishedAt: at,
    })),
  );
}

function snapshot(overrides: Partial<SubscriptionSnapshot>): SubscriptionSnapshot {
  return {
    subscriptionId: "sub_1",
    status: "active",
    renewsAt: new Date(Date.now() + 30 * DAY),
    cancelsAtPeriodEnd: false,
    fetchedAt: new Date(),
    ...overrides,
  };
}

beforeEach(async () => {
  process.env.DM_TRIAL_SESSIONS = "3";
  process.env.PADDLE_PRICE_ID = "pri_test";
  await db.insert(users).values([
    { id: DM, username: "morgan" },
    { id: PLAYER, username: "pip" },
    { id: ADMIN, username: "ada", isAdmin: true },
  ]);
  const [campaign] = await db
    .insert(campaigns)
    .values({ name: "The Glass Road" })
    .returning({ id: campaigns.id });
  campaignId = campaign!.id;
  await db.insert(campaignMembers).values([
    { campaignId, userId: DM, role: "dm" },
    { campaignId, userId: PLAYER, role: "player" },
  ]);
});

afterEach(() => {
  delete process.env.DM_TRIAL_SESSIONS;
  delete process.env.PADDLE_PRICE_ID;
});

// Merged before Paddle was set up: without PADDLE_PRICE_ID Libby must work
// as it did before billing, whatever DM_TRIAL_SESSIONS says.
describe("with billing off", () => {
  beforeEach(() => {
    delete process.env.PADDLE_PRICE_ID;
  });

  it("counts no trial and never pauses a campaign", async () => {
    for (let i = 0; i < 5; i++) await addSession("done");
    expect(await getCampaignDmState(campaignId)).toMatchObject({
      canRun: true,
      onTrial: false,
      pausedFor: null,
      trial: { limit: 0, remaining: 0 },
    });
    expect((await getDmAccount(DM))?.trial).toMatchObject({ limit: 0 });

    // Deleting a session doesn't count either, should billing be turned on.
    await deleteSession(campaignId, `billing-${sessionCount}`, DM, []);
    process.env.PADDLE_PRICE_ID = "pri_test";
    expect((await getDmAccount(DM))?.trial).toMatchObject({ used: 4 });
  });

  it("keeps running a campaign whose DM's access ended", async () => {
    await grantDmCredit({ userId: DM, actorUserId: ADMIN, months: 1, source: "admin" });
    await revokeDmCredit(DM, ADMIN);
    await setBillingCustomer(DM, "cus_1");
    await applySubscriptionSnapshot("cus_1", snapshot({ status: "canceled" }));
    expect(await getCampaignDmState(campaignId)).toMatchObject({ canRun: true, pausedFor: null });
  });

  it("leaves opening campaigns to admins and DMs an admin let in", async () => {
    expect(await canCreateCampaigns(PLAYER)).toBe(false);
    expect(await canCreateCampaigns(ADMIN)).toBe(true);
    await setDmFreeAccess(PLAYER, ADMIN, true);
    expect(await canCreateCampaigns(PLAYER)).toBe(true);
  });
});

function grandfatherStatements(): string[] {
  const dir = fileURLToPath(new URL("../drizzle/", import.meta.url));
  const file = readdirSync(dir).find((name) => name.endsWith("_dm_subscriptions.sql"));
  const text = readFileSync(`${dir}${file}`, "utf8");
  return text
    .slice(text.indexOf("-- Existing DMs"))
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

// The data step at the end of the dm_subscriptions migration, run against
// rows as they stood before it (an admin had set some users to 'active').
describe("the grandfathering migration", () => {
  it("gives every existing DM and active user free access, recorded as grandfathered", async () => {
    const ACTIVE = "100000000000000004";
    await db.insert(users).values({ id: ACTIVE, username: "rook", subscriptionStatus: "active" });
    for (const statement of grandfatherStatements()) await db.execute(sql.raw(statement));

    const rows = await db
      .select({ id: users.id, free: users.dmFreeAccessSince, status: users.subscriptionStatus })
      .from(users);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(DM)?.free).not.toBeNull();
    expect(byId.get(ACTIVE)?.free).not.toBeNull();
    expect(byId.get(ACTIVE)?.status).toBe("none");
    expect(byId.get(PLAYER)?.free).toBeNull();

    const grants = await db
      .select({ userId: dmAccessGrants.userId, action: dmAccessGrants.action })
      .from(dmAccessGrants)
      .where(eq(dmAccessGrants.source, "grandfathered"));
    expect(grants.map((grant) => grant.userId).toSorted()).toEqual([DM, ACTIVE].toSorted());
    expect(grants.every((grant) => grant.action === "free_access")).toBe(true);

    // Billing on or off, the DM's campaign runs past any trial and they can
    // open more; with it off, a player still can't.
    for (let i = 0; i < 5; i++) await addSession("done");
    expect(await getCampaignDmState(campaignId)).toMatchObject({ canRun: true, onTrial: false });
    expect(await canCreateCampaigns(DM)).toBe(true);
    delete process.env.PADDLE_PRICE_ID;
    expect(await getCampaignDmState(campaignId)).toMatchObject({ canRun: true, onTrial: false });
    expect(await canCreateCampaigns(DM)).toBe(true);
    expect(await canCreateCampaigns(PLAYER)).toBe(false);
  });
});

// What /link-campaign tells someone with nothing to link.
describe("getCampaignCreation", () => {
  const STRANGER = "100000000000000009";
  const LISTED = new Set([STRANGER]);
  const NOBODY = new Set<string>();

  it("offers the whole trial to someone who never signed in, as the web app would", async () => {
    const offer = {
      allowed: true,
      refusal: null,
      hasDmAccess: false,
      billingEnabled: true,
      trial: { limit: 3, used: 0, remaining: 3 },
    };
    expect(await getCampaignCreation(STRANGER, NOBODY)).toEqual(offer);
    await recordUserSignIn({ id: STRANGER, username: "sam" });
    expect(await getCampaignCreation(STRANGER, NOBODY)).toEqual(offer);
    expect(await canCreateCampaigns(STRANGER)).toBe(true);
  });

  it("refuses someone who never signed in only while billing is off", async () => {
    delete process.env.DM_TRIAL_SESSIONS;
    expect(await getCampaignCreation(STRANGER, NOBODY)).toMatchObject({
      allowed: true,
      refusal: { reason: "not_subscribed" },
      billingEnabled: true,
      trial: { limit: 0 },
    });
    process.env.DM_TRIAL_SESSIONS = "3";
    delete process.env.PADDLE_PRICE_ID;
    expect(await getCampaignCreation(STRANGER, NOBODY)).toMatchObject({
      allowed: false,
      billingEnabled: false,
      trial: { limit: 0, remaining: 0 },
    });
  });

  it("counts a listed admin who has yet to sign in, with or without a row", async () => {
    delete process.env.PADDLE_PRICE_ID;
    const allowed = { allowed: true, hasDmAccess: true };
    expect(await getCampaignCreation(STRANGER, LISTED)).toMatchObject(allowed);
    // /add-player makes the row before any sign-in.
    await db.insert(users).values({ id: STRANGER, username: "sam" });
    expect(await getCampaignCreation(STRANGER, LISTED)).toMatchObject(allowed);
    // The list applies at sign-in only: signed in and not an admin is refused.
    await recordUserSignIn({ id: STRANGER, username: "sam" });
    expect(await getCampaignCreation(STRANGER, LISTED)).toMatchObject({ allowed: false });
    await recordUserSignIn({ id: STRANGER, username: "sam" }, { isAdmin: true });
    expect(await getCampaignCreation(STRANGER, NOBODY)).toMatchObject(allowed);
  });

  it("is always allowed, saying whether Libby would write the sessions up yet", async () => {
    await addSession("done");
    expect(await getCampaignCreation(DM, NOBODY)).toMatchObject({
      allowed: true,
      refusal: null,
      hasDmAccess: false,
      trial: { used: 1, remaining: 2 },
    });
    await addSession("done");
    await addSession("done");
    const waits = {
      allowed: true,
      refusal: expect.objectContaining({ reason: expect.any(String) }),
      hasDmAccess: false,
      trial: { limit: 3, remaining: 0 },
    };
    const active = { allowed: true, refusal: null, hasDmAccess: true };
    expect(await getCampaignCreation(DM, NOBODY)).toMatchObject(waits);

    await setBillingCustomer(DM, "cus_1");
    await applySubscriptionSnapshot("cus_1", snapshot({}));
    expect(await getCampaignCreation(DM, NOBODY)).toMatchObject(active);
    await applySubscriptionSnapshot("cus_1", snapshot({ status: "canceled" }));
    expect(await getCampaignCreation(DM, NOBODY)).toMatchObject(waits);

    await grantDmCredit({
      userId: DM,
      actorUserId: PLAYER,
      months: 1,
      source: "sponsor",
      campaignId,
      checkoutId: "chk_1",
    });
    expect(await getCampaignCreation(DM, NOBODY)).toMatchObject(active);
    await revokeDmCredit(DM, ADMIN);
    expect(await getCampaignCreation(DM, NOBODY)).toMatchObject(waits);

    await setDmFreeAccess(DM, ADMIN, true);
    expect(await getCampaignCreation(DM, NOBODY)).toMatchObject(active);
  });
});

// Why a DM's new sessions wait to be written up. It never refuses a campaign.
describe("the reason sessions wait", () => {
  // The DM's campaign must give the same reason, and only then.
  const refusalFor = async () => {
    const { allowed, refusal } = await getCampaignCreation(DM, new Set());
    expect(allowed).toBe(true);
    expect(await getCampaignDmState(campaignId)).toMatchObject({
      canRun: refusal === null,
      pausedFor: refusal,
    });
    return refusal;
  };
  const subscription = async (overrides: Partial<SubscriptionSnapshot>) => {
    await setBillingCustomer(DM, "cus_1");
    await applySubscriptionSnapshot("cus_1", snapshot(overrides));
  };
  const useTrial = async () => {
    for (let i = 0; i < 3; i++) await addSession("done");
  };

  it("is the ended subscription, not the trial its paid sessions used up", async () => {
    await useTrial();
    expect(await refusalFor()).toEqual({ reason: "trial_used", action: "subscribe" });
    await subscription({ status: "canceled", renewsAt: new Date(Date.now() - DAY) });
    expect(await refusalFor()).toEqual({ reason: "subscription_ended", action: "renew" });
    delete process.env.DM_TRIAL_SESSIONS;
    expect(await refusalFor()).toEqual({ reason: "subscription_ended", action: "renew" });
  });

  it("is nothing while an ended subscription leaves trial sessions, credit or free access", async () => {
    await subscription({ status: "canceled" });
    expect(await refusalFor()).toBeNull();
    await useTrial();
    expect(await refusalFor()).toEqual({ reason: "subscription_ended", action: "renew" });
    await grantDmCredit({ userId: DM, actorUserId: ADMIN, months: 1, source: "admin" });
    expect(await refusalFor()).toBeNull();
    await revokeDmCredit(DM, ADMIN);
    await setDmFreeAccess(DM, ADMIN, true);
    expect(await refusalFor()).toBeNull();
  });

  it.each([
    ["past due", { status: "past_due" as const, renewsAt: new Date(Date.now() - DAY) }],
    ["cancelled but paid up", { cancelsAtPeriodEnd: true }],
  ])("is nothing while a subscription is %s", async (_case, overrides) => {
    await useTrial();
    await subscription(overrides);
    expect(await refusalFor()).toBeNull();
  });

  it("is the credit that ran out when they never subscribed", async () => {
    await db
      .update(users)
      .set({ dmCreditUntil: new Date(Date.now() - DAY) })
      .where(eq(users.id, DM));
    // Trial sessions left still run.
    expect(await refusalFor()).toBeNull();
    await useTrial();
    expect(await refusalFor()).toEqual({ reason: "credit_ended", action: "subscribe" });
    delete process.env.DM_TRIAL_SESSIONS;
    expect(await refusalFor()).toEqual({ reason: "credit_ended", action: "subscribe" });
  });

  const day = (ago: number) => new Date(Date.now() - ago * DAY);
  const same = day(5);
  it.each([
    ["credit after the subscription", day(1), day(30), "credit_ended"],
    ["the subscription after credit", day(30), day(1), "subscription_ended"],
    ["both at the same moment", same, same, "subscription_ended"],
    ["the subscription on an unknown date", day(1), null, "subscription_ended"],
    ["only the subscription", null, day(1), "subscription_ended"],
  ])("is what ended last, still to renew: %s", async (_case, credit, renewsAt, reason) => {
    await useTrial();
    await subscription({ status: "canceled", renewsAt });
    await db.update(users).set({ dmCreditUntil: credit }).where(eq(users.id, DM));
    expect(await refusalFor()).toEqual({ reason, action: "renew" });
  });

  it("is the free access or credit a site admin ended, not the trial it used up", async () => {
    await setDmFreeAccess(DM, ADMIN, true);
    await useTrial();
    await setDmFreeAccess(DM, ADMIN, false);
    expect(await refusalFor()).toEqual({ reason: "free_access_ended", action: "subscribe" });
    await grantDmCredit({ userId: DM, actorUserId: ADMIN, months: 1, source: "admin" });
    await revokeDmCredit(DM, ADMIN);
    expect(await refusalFor()).toEqual({ reason: "credit_revoked", action: "subscribe" });
    delete process.env.DM_TRIAL_SESSIONS;
    expect(await refusalFor()).toEqual({ reason: "credit_revoked", action: "subscribe" });
  });

  it("is the trial once they went on with it after that", async () => {
    await setDmFreeAccess(DM, ADMIN, true);
    await useTrial();
    await setDmFreeAccess(DM, ADMIN, false);
    await db.update(dmAccessGrants).set({ createdAt: new Date(Date.now() - DAY) });
    expect(await refusalFor()).toMatchObject({ reason: "free_access_ended" });
    // What Libby did with a session decides, not when it was played: these
    // are older than the free access, and one on the trial was done before.
    await db.update(sessions).set({ billingBasis: "trial", startedAt: day(30) });
    await finished(day(20));
    expect(await refusalFor()).toMatchObject({ reason: "free_access_ended" });
    await finished(new Date());
    expect(await refusalFor()).toEqual({ reason: "trial_used", action: "subscribe" });
  });

  it("is the trial while Libby works on what they went on with, not while it waits", async () => {
    process.env.DM_TRIAL_SESSIONS = "1";
    await setDmFreeAccess(DM, ADMIN, true);
    await setDmFreeAccess(DM, ADMIN, false);
    await addSession("transcribing");
    const id = `billing-${sessionCount}`;
    const runId = randomUUID();
    const work = { id: runId, sessionId: id, kind: "recording", status: "transcribing" } as const;
    await db.insert(processingRuns).values(work);
    await db.update(sessions).set({ activeRunId: runId, billingBasis: "trial" });
    expect(await refusalFor()).toMatchObject({ reason: "trial_used" });
    await db.update(processingRuns).set({ billingWaitingSince: new Date() });
    expect(await refusalFor()).toMatchObject({ reason: "free_access_ended" });
    // Nor once a site admin stops the rewrite of an older one: nothing was done.
    const older = new Date(Date.now() - DAY);
    await db
      .insert(processingRuns)
      .values({ ...work, id: randomUUID(), status: "done", createdAt: older, finishedAt: older });
    await db.update(sessions).set({ status: "done" });
    await failProcessingRun(runId, "stopped by an admin");
    expect(await refusalFor()).toMatchObject({ reason: "free_access_ended" });
  });

  it("is whichever ended last of that, credit and a subscription", async () => {
    await useTrial();
    await setDmFreeAccess(DM, ADMIN, true);
    await setDmFreeAccess(DM, ADMIN, false);
    const ended = async (at: Date) => {
      await db.update(dmAccessGrants).set({ createdAt: at });
      return refusalFor();
    };
    await db
      .update(users)
      .set({ dmCreditUntil: day(5) })
      .where(eq(users.id, DM));
    expect(await ended(day(1))).toEqual({ reason: "free_access_ended", action: "subscribe" });
    expect(await ended(day(9))).toEqual({ reason: "credit_ended", action: "subscribe" });
    await subscription({ status: "canceled", renewsAt: day(3) });
    expect(await ended(day(1))).toEqual({ reason: "free_access_ended", action: "renew" });
    expect(await ended(day(4))).toEqual({ reason: "subscription_ended", action: "renew" });
    // On an unknown date it stays the reason.
    await subscription({ status: "canceled", renewsAt: null });
    await db.update(users).set({ dmCreditUntil: null }).where(eq(users.id, DM));
    expect(await ended(day(1))).toEqual({ reason: "subscription_ended", action: "renew" });
  });

  it("isn't given for a former site admin, whose sessions were never on the trial", async () => {
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, DM));
    await useTrial();
    await revokeAdmin(ADMIN, DM);
    expect(await refusalFor()).toEqual({ reason: null, action: "subscribe" });
  });

  it("is having no subscription when there was never anything else", async () => {
    delete process.env.DM_TRIAL_SESSIONS;
    expect(await refusalFor()).toEqual({ reason: "not_subscribed", action: "subscribe" });
  });
});

describe("the session trial", () => {
  it("counts every session Libby processed that hasn't failed, then holds the next", async () => {
    expect(await getCampaignDmState(campaignId)).toMatchObject({
      onTrial: true,
      canRun: true,
      trial: { limit: 3, used: 0, remaining: 3 },
    });
    expect(await canCreateCampaigns(PLAYER)).toBe(true);

    await addSession("done");
    await addSession("failed");
    await addSession("transcribing");
    await addSession("recording");

    expect(await getCampaignDmState(campaignId)).toMatchObject({
      canRun: false,
      pausedFor: { reason: "trial_used" },
      trial: { used: 3, remaining: 0 },
    });
    expect(await canCreateCampaigns(DM)).toBe(true);
  });

  it("counts no session Libby hasn't processed", async () => {
    await addSession("recording");
    await db.update(sessions).set({ billingBasis: null });
    expect((await getDmAccount(DM))?.trial).toMatchObject({ used: 0 });
  });

  it("keeps a deleted session's slot used, but a deleted failed one never counted", async () => {
    await addSession("done");
    await addSession("failed");
    await deleteSession(campaignId, `billing-${sessionCount - 1}`, DM, []);
    await deleteSession(campaignId, `billing-${sessionCount}`, DM, []);

    expect(await getCampaignDmState(campaignId)).toMatchObject({
      canRun: true,
      trial: { used: 1, remaining: 2 },
    });
    expect((await getDmAccount(DM))?.trial).toMatchObject({ used: 1 });
  });

  it("is off without DM_TRIAL_SESSIONS", async () => {
    delete process.env.DM_TRIAL_SESSIONS;
    expect(await getCampaignDmState(campaignId)).toMatchObject({ canRun: false, onTrial: false });
    expect(await canCreateCampaigns(DM)).toBe(true);
  });
});

describe("credit", () => {
  it("stacks months and restarts a paused campaign", async () => {
    for (let i = 0; i < 3; i++) await addSession("done");
    const first = await grantDmCredit({
      userId: DM,
      months: 2,
      source: "admin",
      actorUserId: ADMIN,
    });
    const second = await grantDmCredit({
      userId: DM,
      months: 1,
      source: "admin",
      actorUserId: ADMIN,
    });

    expect(second.creditUntil!.getTime()).toBeGreaterThan(first.creditUntil!.getTime() + 27 * DAY);
    expect(await getCampaignDmState(campaignId)).toMatchObject({ canRun: true, onTrial: false });
  });

  it("applies a sponsored checkout once and lists who paid", async () => {
    const grant = {
      userId: DM,
      months: 2,
      source: "sponsor" as const,
      actorUserId: PLAYER,
      campaignId,
      checkoutId: "cs_test_1",
    };
    const first = await grantDmCredit(grant);
    const again = await grantDmCredit(grant);

    expect(first.applied).toBe(true);
    expect(again).toMatchObject({ applied: false, creditUntil: first.creditUntil });
    expect(await listDmSponsorships(DM)).toEqual([
      expect.objectContaining({ sponsorName: "pip", months: 2, campaignName: "The Glass Road" }),
    ]);
  });

  it("starts after the period a subscriber has paid for", async () => {
    const renewsAt = new Date(Date.now() + 20 * DAY);
    await setBillingCustomer(DM, "cus_1");
    await applySubscriptionSnapshot("cus_1", snapshot({ renewsAt }));

    const change = await grantDmCredit({
      userId: DM,
      months: 1,
      source: "admin",
      actorUserId: ADMIN,
    });

    expect(change.billingSubscriptionId).toBe("sub_1");
    const days = (change.creditUntil!.getTime() - renewsAt.getTime()) / DAY;
    expect(days).toBeGreaterThanOrEqual(28);
    expect(days).toBeLessThanOrEqual(31);
  });

  it("is taken back whole, and the trail records every change", async () => {
    for (let i = 0; i < 3; i++) await addSession("done");
    await grantDmCredit({ userId: DM, months: 1, source: "admin", actorUserId: ADMIN });
    expect((await revokeDmCredit(DM, ADMIN)).applied).toBe(true);
    expect((await revokeDmCredit(DM, ADMIN)).applied).toBe(false);
    expect(await getCampaignDmState(campaignId)).toMatchObject({ canRun: false });

    expect(await setDmFreeAccess(DM, ADMIN, true)).toBe(true);
    expect(await setDmFreeAccess(DM, ADMIN, true)).toBe(false);
    expect(await getCampaignDmState(campaignId)).toMatchObject({ canRun: true });

    const trail = await listRecentDmGrants();
    expect(trail.map((entry) => [entry.action, entry.actorUsername, entry.username])).toEqual([
      ["free_access", "ada", "morgan"],
      ["revoke_credit", "ada", "morgan"],
      ["credit", "ada", "morgan"],
    ]);
  });
});

describe("subscriptions", () => {
  it("keeps the first billing customer made for a user", async () => {
    expect(await setBillingCustomer(DM, "cus_1")).toBe("cus_1");
    expect(await setBillingCustomer(DM, "cus_2")).toBe("cus_1");
  });

  it("never lets an older fetch overwrite a newer one", async () => {
    await setBillingCustomer(DM, "cus_1");
    const now = Date.now();
    expect(await applySubscriptionSnapshot("cus_1", snapshot({ fetchedAt: new Date(now) }))).toBe(
      DM,
    );
    expect(
      await applySubscriptionSnapshot(
        "cus_1",
        snapshot({ status: "canceled", fetchedAt: new Date(now - 5000) }),
      ),
    ).toBeNull();

    const account = await getDmAccount(DM);
    expect(account).toMatchObject({ subscriptionStatus: "active", hasDmAccess: true });
  });

  it("pauses for the subscription once a paid subscription ends", async () => {
    for (let i = 0; i < 3; i++) await addSession("done");
    await setBillingCustomer(DM, "cus_1");
    await applySubscriptionSnapshot("cus_1", snapshot({ status: "canceled" }));
    expect(await getCampaignDmState(campaignId)).toMatchObject({
      canRun: false,
      pausedFor: { reason: "subscription_ended" },
    });
  });
});

describe("webhook events", () => {
  it("are handled once, but a failed one can be claimed again", async () => {
    const event = { id: "evt_1", type: "invoice.paid", customerId: "cus_1" };
    expect(await claimBillingEvent(event)).toBe(true);
    expect(await claimBillingEvent(event)).toBe(true);
    await markBillingEventProcessed("evt_1");
    expect(await claimBillingEvent(event)).toBe(false);
  });
});
