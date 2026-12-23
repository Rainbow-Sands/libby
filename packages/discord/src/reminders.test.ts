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
  postedSessionAt: null as Date | null,
}));
const db = vi.hoisted(() => ({
  claimCampaignReminder: vi.fn(),
  getCampaignCast: vi.fn(async () => [{ userId: "alice" }, { userId: "bob" }]),
  getCampaignReminder: vi.fn(),
  getCampaignRemindersForChannel: vi.fn(async (): Promise<unknown[]> => []),
  getUnpostedCampaignReminders: vi.fn(),
  getDueCampaignReminders: vi.fn(),
  setCampaignReminderPosted: vi.fn(),
}));
vi.mock("@rainbot/db", async (importOriginal) => {
  const { nextSessionAfter, REMINDER_LEAD_MS } =
    await importOriginal<typeof import("@rainbot/db")>();
  return { ...db, nextSessionAfter, REMINDER_LEAD_MS };
});

const { createReminderPoll } = await import("./reminders.ts");

// What the channel holds, as Discord keeps it.
let channel: { author: { id: string }; content: string; createdTimestamp: number }[];
const said = (content: string, id = "someone") => ({
  author: { id },
  content,
  createdTimestamp: NOW.getTime() - 24 * 60 * 60_000,
});
type Sent = { content: string; nonce: string; enforceNonce: boolean };
const send = vi.fn(async (_: Sent) => {});
const post = async ({ content }: Sent) => void channel.push(said(content, "libby"));
const fetchMessages = vi.fn();
const bot = {
  channels: {
    fetch: vi.fn(async () => ({
      isSendable: () => true,
      send,
      messages: { fetch: fetchMessages },
      client: { user: { id: "libby" } },
    })),
  },
} as unknown as Client;
let now: Date;
let poll: () => Promise<void>;
const sendDueReminders = (at: Date) => ((now = at), poll());
const restart = () => void (poll = createReminderPoll(bot, () => now));
const lostAnswer = new Error("connection closed");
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
  Object.assign(stored, {
    nextSessionAt: SESSION,
    recapUserId: null,
    recapSessionAt: null,
    postedSessionAt: null,
    campaignName: "The Sunken Library",
  });
  db.claimCampaignReminder.mockReset().mockImplementation(claim);
  db.getCampaignReminder.mockReset().mockImplementation(async () => ({ ...stored }));
  db.getUnpostedCampaignReminders
    .mockReset()
    .mockImplementation(async (after: Date) =>
      stored.recapSessionAt &&
      stored.recapSessionAt > after &&
      stored.recapSessionAt !== stored.postedSessionAt
        ? [{ ...stored }]
        : [],
    );
  db.setCampaignReminderPosted
    .mockReset()
    .mockImplementation(async (_id: string, at: Date) => void (stored.postedSessionAt = at));
  channel = [said("hi")];
  send.mockReset().mockImplementation(post);
  fetchMessages.mockReset().mockImplementation(async () => new Map(channel.entries()));
  restart();
  db.getDueCampaignReminders.mockImplementation(async (until: Date) =>
    stored.nextSessionAt <= until ? [{ ...stored }] : [],
  );
});

describe("a session reminder", () => {
  it("is posted once", async () => {
    await sendDueReminders(NOW);
    await sendDueReminders(minutes(1));
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].content).toContain("Recap duty: <@alice>");
    expect(stored.nextSessionAt).toEqual(NEXT);
  });

  it("is posted by the next poll when the answer to its claim is lost", async () => {
    db.claimCampaignReminder.mockImplementationOnce(async (...args: Parameters<typeof claim>) => {
      await claim(...args);
      throw new Error("connection closed");
    });
    await sendDueReminders(NOW);
    expect(send).not.toHaveBeenCalled();
    await sendDueReminders(minutes(1));
    await sendDueReminders(minutes(2));
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].content).toContain("Recap duty: <@alice>");
  });

  it("is claimed again when its claim never reached the database", async () => {
    db.claimCampaignReminder.mockRejectedValueOnce(new Error("database down"));
    await sendDueReminders(NOW);
    await sendDueReminders(minutes(1));
    expect(db.claimCampaignReminder).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it("is tried again when Discord fails, naming whoever is on recap duty by then", async () => {
    send.mockRejectedValueOnce(new Error("Discord is down"));
    await sendDueReminders(NOW);
    stored.recapUserId = "bob";
    await sendDueReminders(minutes(1));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].content).toContain("Recap duty: <@bob>");
    // So Discord drops the second, should it have posted the first.
    expect(send.mock.calls[1]![0].nonce).toBe(send.mock.calls[0]![0].nonce);
    expect(send.mock.calls[0]![0].nonce.length).toBeLessThanOrEqual(25);
    // Without this Discord doesn't look at the nonce.
    expect(send.mock.calls[1]![0].enforceNonce).toBe(true);
  });

  it("is given up once the session starts, or is moved", async () => {
    send.mockRejectedValueOnce(new Error("Discord is down"));
    await sendDueReminders(NOW);
    await sendDueReminders(minutes(30));
    expect(send).toHaveBeenCalledOnce();

    Object.assign(stored, { nextSessionAt: SESSION });
    send.mockRejectedValueOnce(new Error("Discord is down"));
    await sendDueReminders(NOW);
    stored.nextSessionAt = new Date("2026-12-20T12:00:00Z");
    await sendDueReminders(minutes(1));
    await sendDueReminders(minutes(2));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("isn't held up by another campaign's", async () => {
    const other = { ...stored, campaignId: "other" };
    db.getDueCampaignReminders.mockResolvedValueOnce([other, { ...stored }]);
    db.claimCampaignReminder.mockRejectedValueOnce(new Error("connection closed"));
    await sendDueReminders(NOW);
    expect(send).toHaveBeenCalledOnce();
    // Forgets the other one.
    db.getCampaignReminder.mockResolvedValueOnce(null);
    await sendDueReminders(minutes(1));
  });

  it("isn't held up by another campaign's slow channel", async () => {
    const other = { ...stored, campaignId: "other" };
    db.getDueCampaignReminders.mockResolvedValueOnce([other]);
    db.claimCampaignReminder.mockResolvedValueOnce({ claimed: true });
    db.getCampaignReminder.mockResolvedValueOnce({
      ...other,
      nextSessionAt: NEXT,
      recapSessionAt: SESSION,
    });
    let answer: (() => void) | undefined;
    send.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const slow = sendDueReminders(NOW);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());

    await sendDueReminders(minutes(1));
    await sendDueReminders(minutes(2));
    expect(send).toHaveBeenCalledTimes(2);
    expect(stored.postedSessionAt).toEqual(SESSION);
    answer!();
    await slow;
  });

  it("is tried by one poll at a time", async () => {
    let answer: (() => void) | undefined;
    send.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const slow = sendDueReminders(NOW);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await sendDueReminders(minutes(1));
    answer!();
    await slow;
    await sendDueReminders(minutes(2));
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["getCampaignReminder", "getCampaignCast"] as const)(
    "isn't posted when the session starts while %s is still running",
    async (query) => {
      const real = db[query].getMockImplementation()!;
      db[query].mockImplementationOnce(async (): Promise<never> => {
        const result = await real();
        now = minutes(30);
        return result as never;
      });
      await sendDueReminders(minutes(29));
      await sendDueReminders(minutes(31));
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("isn't posted by a bot that lost the claim to another", async () => {
    db.claimCampaignReminder.mockImplementationOnce(async (...args: Parameters<typeof claim>) => {
      await claim(...args);
      return { claimed: false };
    });
    await sendDueReminders(NOW);
    await sendDueReminders(minutes(1));
    expect(send).not.toHaveBeenCalled();
  });

  it("is posted when its claim comes through only after the next poll looked", async () => {
    db.claimCampaignReminder.mockRejectedValueOnce(lostAnswer);
    await sendDueReminders(NOW);
    db.claimCampaignReminder.mockImplementationOnce(async (...args: Parameters<typeof claim>) => {
      await claim(...args);
      return { claimed: false };
    });
    await sendDueReminders(minutes(1));
    expect(send).toHaveBeenCalledOnce();
  });

  it("isn't posted twice when Discord took it but its answer was lost", async () => {
    send.mockImplementationOnce(async (message) => {
      await post(message);
      throw lostAnswer;
    });
    await sendDueReminders(NOW);
    // Discord doesn't answer for longer than it remembers the nonce.
    fetchMessages.mockRejectedValue(Object.assign(new Error("down"), { status: 503 }));
    for (let minute = 1; minute < 20; minute++) await sendDueReminders(minutes(minute));
    fetchMessages.mockImplementation(async () => new Map(channel.entries()));
    await sendDueReminders(minutes(20));
    await sendDueReminders(minutes(21));
    expect(send).toHaveBeenCalledOnce();
    expect(fetchMessages).toHaveBeenCalledTimes(20);
  });

  it.each([
    ["refuses", () => Promise.reject(Object.assign(new Error("no"), { status: 403 }))],
    ["shows nothing of", () => Promise.resolve(new Map())],
  ])("is tried again when Discord %s the channel's messages", async (_what, history) => {
    send.mockRejectedValueOnce(new Error("Discord is down"));
    fetchMessages.mockImplementation(history);
    await sendDueReminders(NOW);
    await sendDueReminders(minutes(1));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("is stored as posted once the database is back, without posting it again", async () => {
    db.setCampaignReminderPosted.mockRejectedValueOnce(new Error("database down"));
    await sendDueReminders(NOW);
    channel = [said("hi")];
    await sendDueReminders(minutes(1));
    await sendDueReminders(minutes(2));
    expect(send).toHaveBeenCalledOnce();
    expect(db.setCampaignReminderPosted).toHaveBeenCalledTimes(2);
    expect(stored.postedSessionAt).toEqual(SESSION);
  });

  describe("after a restart", () => {
    it("is posted when it was only claimed", async () => {
      await claim("", SESSION, NEXT, true);
      await sendDueReminders(minutes(1));
      await sendDueReminders(minutes(2));
      expect(send).toHaveBeenCalledOnce();
      expect(db.getUnpostedCampaignReminders).toHaveBeenCalledOnce();
    });

    it.each([
      ["somebody deleted it", () => void (channel = [said("hi")])],
      ["the campaign was renamed", () => void (stored.campaignName = "The Drowned Stacks")],
    ])("isn't posted again when %s", async (_what, change) => {
      await sendDueReminders(NOW);
      change();
      restart();
      await sendDueReminders(minutes(1));
      expect(send).toHaveBeenCalledOnce();
      expect(fetchMessages).not.toHaveBeenCalled();
    });

    describe("that came before it was stored as posted", () => {
      beforeEach(async () => {
        db.setCampaignReminderPosted.mockRejectedValueOnce(new Error("database down"));
        await sendDueReminders(NOW);
        expect(stored.postedSessionAt).toBeNull();
        restart();
      });

      it("is found in the channel by its session, whatever the campaign is called now", async () => {
        stored.campaignName = "The Drowned Stacks";
        await sendDueReminders(minutes(1));
        expect(send).toHaveBeenCalledOnce();
        // So the next restart needn't look.
        expect(stored.postedSessionAt).toEqual(SESSION);
      });

      it("doesn't take someone's copy of it for its own", async () => {
        channel = channel.map((message) => ({ ...message, author: { id: "someone" } }));
        await sendDueReminders(minutes(1));
        expect(send).toHaveBeenCalledTimes(2);
      });

      it("doesn't take the reminder of another campaign or session for its own", async () => {
        stored.campaignName = "The Drowned Stacks";
        const neighbour = { campaignId: "other", campaignName: "The Sunken Library" };
        db.getCampaignRemindersForChannel.mockResolvedValueOnce([{ ...stored }, neighbour]);
        const lastWeek = channel.at(-1)!.content.replace(/<t:\d+/, "<t:1");
        channel.push(said(lastWeek, "libby"));
        await sendDueReminders(minutes(1));
        expect(send).toHaveBeenCalledTimes(2);
      });
    });

    it("isn't posted when nothing tells whether it was", async () => {
      await claim("", SESSION, NEXT, true);
      const busy = Array.from({ length: 100 }, () => ({
        ...said("hi"),
        createdTimestamp: NOW.getTime(),
      }));
      for (const history of [[], busy]) {
        restart();
        fetchMessages.mockResolvedValue(new Map(history.entries()));
        await sendDueReminders(minutes(1));
      }
      expect(send).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledTimes(2);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining("doesn't show whether it was posted"),
      );
    });

    it("isn't posted for a time the session was moved away from", async () => {
      await claim("", SESSION, NEXT, true);
      const schedule = { ...stored.schedule, minuteOfDay: 1410 };
      const moved = { ...stored, schedule, nextSessionAt: new Date("2026-12-18T23:30:00Z") };
      db.getCampaignReminder.mockResolvedValue(moved);
      await sendDueReminders(minutes(1));
      expect(send).not.toHaveBeenCalled();
    });
  });
});
