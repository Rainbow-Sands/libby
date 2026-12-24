import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import {
  claimCampaignReminder,
  getCampaignReminder,
  getUnpostedCampaignReminders,
  setCampaignReminderChannel,
  setCampaignReminderPosted,
  setCampaignReminderSchedule,
  skipCampaignRecapper,
} from "./reminders.ts";
import { campaignMembers, users } from "./schema.ts";
import { createCampaign } from "./testing/fixtures.ts";

const SESSION = new Date("2026-12-18T22:30:00Z");
const NEXT = new Date("2026-12-25T22:30:00Z");
const BEFORE = new Date("2026-12-18T22:00:00Z");
const schedule = { dayOfWeek: 5, minuteOfDay: 1350, timeZone: "UTC" };
let campaignId: string;

beforeEach(async () => {
  campaignId = await createCampaign();
  const ids = ["alice", "bob", "carol"];
  await db.insert(users).values(ids.map((id) => ({ id, username: id })));
  await db.insert(campaignMembers).values(
    ids.map((userId, i) => ({
      campaignId,
      userId,
      recapRotation: true,
      joinedAt: new Date(Date.UTC(2026, 0, 1 + i)),
    })),
  );
  await setCampaignReminderChannel({ campaignId, channelId: "channel-1", channelName: null });
  await setCampaignReminderSchedule(campaignId, schedule, SESSION);
});

const onDuty = async () => (await getCampaignReminder(campaignId))?.recapUserId;
const alice = { recapUserId: "alice", recapSessionAt: SESSION };

describe("skipping the recapper it names", () => {
  beforeEach(async () => {
    await claimCampaignReminder(campaignId, SESSION, NEXT, true);
    expect(await onDuty()).toBe("alice");
  });

  it("skips one person when it is repeated", async () => {
    for (let i = 0; i < 2; i++) {
      expect(await skipCampaignRecapper(campaignId, BEFORE, alice)).toEqual({
        status: "skipped",
        skippedUserId: "alice",
        recapUserId: "bob",
      });
    }
    expect(await onDuty()).toBe("bob");
    const [carol] = await db
      .select({ at: campaignMembers.lastRecappedAt })
      .from(campaignMembers)
      .where(eq(campaignMembers.userId, "carol"));
    expect(carol?.at).toBeNull();
  });

  it("skips one person when several do it at once", async () => {
    const results = await Promise.all(
      Array.from({ length: 4 }, () => skipCampaignRecapper(campaignId, BEFORE, alice)),
    );
    expect(results).toEqual(results.map(() => expect.objectContaining({ recapUserId: "bob" })));
    expect(await onDuty()).toBe("bob");
  });

  it("refuses to skip anyone but whom it names", async () => {
    const week = 7 * 24 * 60 * 60_000;
    for (const other of [
      { recapUserId: "alice", recapSessionAt: new Date(SESSION.getTime() - week) },
      { recapUserId: "bob", recapSessionAt: SESSION },
    ]) {
      expect(await skipCampaignRecapper(campaignId, BEFORE, other)).toEqual({ status: "changed" });
    }
    expect(await onDuty()).toBe("alice");
  });

  it("still skips whoever is on duty without a name", async () => {
    await skipCampaignRecapper(campaignId, BEFORE);
    await skipCampaignRecapper(campaignId, BEFORE);
    expect(await onDuty()).toBe("carol");
  });
});

describe("getUnpostedCampaignReminders", () => {
  it("leaves out a reminder stored as posted, until the next is claimed", async () => {
    await claimCampaignReminder(campaignId, SESSION, NEXT, true);
    await setCampaignReminderPosted(campaignId, SESSION);
    expect(await getUnpostedCampaignReminders(BEFORE)).toEqual([]);
    await claimCampaignReminder(campaignId, NEXT, new Date("2027-01-01T22:30:00Z"), true);
    expect(await getUnpostedCampaignReminders(BEFORE)).toMatchObject([{ recapSessionAt: NEXT }]);
  });

  it("lists a claimed reminder until its session starts", async () => {
    expect(await getUnpostedCampaignReminders(BEFORE)).toEqual([]);
    await claimCampaignReminder(campaignId, SESSION, NEXT, true);
    expect(await getUnpostedCampaignReminders(BEFORE)).toMatchObject([
      { campaignId, recapSessionAt: SESSION, nextSessionAt: NEXT, schedule },
    ]);
    expect(await getUnpostedCampaignReminders(SESSION)).toEqual([]);
  });
});
