import type { Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

// One campaign's reminder, claimed as the database does.
const NOW = new Date("2026-12-18T22:00:00Z");
const SESSION = new Date("2026-12-18T22:30:00Z");
const NEXT = new Date("2026-12-25T22:30:00Z");
const stored = vi.hoisted(() => ({
  campaignId: "3f2c1a7e-9b1d-4c3e-8f2a-1b2c3d4e5f60",
  campaignName: "The Sunken Library",
  channelId: "channel-1",
  channelName: "game",
  schedule: { dayOfWeek: 5, minuteOfDay: 1350, timeZone: "UTC" },
  nextSessionAt: new Date(0),
  recapUserId: null as string | null,
  recapSessionAt: null as Date | null,
}));
const db = vi.hoisted(() => ({
  claimCampaignReminder: vi.fn(),
  getCampaignCast: vi.fn(async () => [{ userId: "alice" }, { userId: "bob" }]),
  getCampaignReminder: vi.fn(),
  getDueCampaignReminders: vi.fn(),
}));
vi.mock("@rainbot/db", async (importOriginal) => {
  const { nextSessionAfter, REMINDER_LEAD_MS } =
    await importOriginal<typeof import("@rainbot/db")>();
  return { ...db, nextSessionAfter, REMINDER_LEAD_MS };
});

const { sendDueReminders } = await import("./reminders.ts");

const send = vi.fn(async (_: { content: string; nonce: string }) => {});
const bot = {
  channels: { fetch: vi.fn(async () => ({ isSendable: () => true, send })) },
} as unknown as Client;
const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);
const claim = async (_id: string, occurrence: Date, next: Date, assign: boolean) => {
  if (stored.nextSessionAt.getTime() !== occurrence.getTime()) return { claimed: false };
  stored.nextSessionAt = next;
  if (assign) Object.assign(stored, { recapUserId: "alice", recapSessionAt: occurrence });
  return { claimed: true, recapUserId: assign ? "alice" : null };
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  Object.assign(stored, { nextSessionAt: SESSION, recapUserId: null, recapSessionAt: null });
  db.claimCampaignReminder.mockReset().mockImplementation(claim);
  db.getCampaignReminder.mockReset().mockImplementation(async () => ({ ...stored }));
  db.getDueCampaignReminders.mockImplementation(async (until: Date) =>
    stored.nextSessionAt <= until ? [{ ...stored }] : [],
  );
});

describe("a session reminder", () => {
  it("is posted once", async () => {
    await sendDueReminders(bot, NOW);
    await sendDueReminders(bot, minutes(1));
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].content).toContain("Recap duty: <@alice>");
    expect(stored.nextSessionAt).toEqual(NEXT);
  });

  it("is posted by the next poll when the answer to its claim is lost", async () => {
    db.claimCampaignReminder.mockImplementationOnce(async (...args: Parameters<typeof claim>) => {
      await claim(...args);
      throw new Error("connection closed");
    });
    await sendDueReminders(bot, NOW);
    expect(send).not.toHaveBeenCalled();
    await sendDueReminders(bot, minutes(1));
    await sendDueReminders(bot, minutes(2));
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].content).toContain("Recap duty: <@alice>");
  });

  it("is claimed again when its claim never reached the database", async () => {
    db.claimCampaignReminder.mockRejectedValueOnce(new Error("database down"));
    await sendDueReminders(bot, NOW);
    await sendDueReminders(bot, minutes(1));
    expect(db.claimCampaignReminder).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("is tried again when Discord fails, naming whoever is on recap duty by then", async () => {
    send.mockRejectedValueOnce(new Error("Discord is down"));
    await sendDueReminders(bot, NOW);
    stored.recapUserId = "bob";
    await sendDueReminders(bot, minutes(1));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].content).toContain("Recap duty: <@bob>");
    // So Discord drops the second, should it have posted the first.
    expect(send.mock.calls[1]![0].nonce).toBe(send.mock.calls[0]![0].nonce);
    expect(send.mock.calls[0]![0].nonce.length).toBeLessThanOrEqual(25);
  });

  it("is given up once the session starts, or is moved", async () => {
    send.mockRejectedValueOnce(new Error("Discord is down"));
    await sendDueReminders(bot, NOW);
    await sendDueReminders(bot, minutes(30));
    expect(send).toHaveBeenCalledOnce();

    Object.assign(stored, { nextSessionAt: SESSION });
    send.mockRejectedValueOnce(new Error("Discord is down"));
    await sendDueReminders(bot, NOW);
    stored.nextSessionAt = new Date("2026-12-20T12:00:00Z");
    await sendDueReminders(bot, minutes(1));
    await sendDueReminders(bot, minutes(2));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("isn't held up by another campaign's", async () => {
    const other = { ...stored, campaignId: "other" };
    db.getDueCampaignReminders.mockResolvedValueOnce([other, { ...stored }]);
    db.claimCampaignReminder.mockRejectedValueOnce(new Error("connection closed"));
    await sendDueReminders(bot, NOW);
    expect(send).toHaveBeenCalledOnce();
    // Forgets the other one.
    db.getCampaignReminder.mockResolvedValueOnce(null);
    await sendDueReminders(bot, minutes(1));
  });
});
