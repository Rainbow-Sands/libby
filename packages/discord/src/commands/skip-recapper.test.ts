import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getCampaignAccess: vi.fn(),
  getCampaignMeta: vi.fn(),
  getCampaignReminder: vi.fn(),
  getCampaignRemindersForChannel: vi.fn(),
  getCampaignsForGuild: vi.fn(),
  skipCampaignRecapper: vi.fn(),
}));
vi.mock("@rainbot/db", () => db);

const { skipRecapper } = await import("./skip-recapper.ts");

type HandlerArg = Parameters<typeof skipRecapper.handler>[0];

const CAMPAIGN = "3f2c1a7e-9b1d-4c3e-8f2a-1b2c3d4e5f60";

function fakeCommand() {
  return {
    guildId: "guild-1",
    channelId: "channel-1",
    user: { id: "111" },
    options: { getString: () => CAMPAIGN },
    reply: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getCampaignMeta.mockResolvedValue({
    guildId: "guild-1",
    name: "Curse of Strahd",
    dmId: "dm-1",
  });
  db.getCampaignAccess.mockResolvedValue({ isMember: true });
});

describe("/skip-recapper", () => {
  it("means the same person when it is tried again after an error, for a while", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recapSessionAt = new Date("2026-12-12T23:00:00Z");
    const onDuty = (recapUserId: string) =>
      db.getCampaignReminder.mockResolvedValue({ recapUserId, recapSessionAt });
    const skips = () => db.skipCampaignRecapper.mock.calls.map(([, , who]) => who.recapUserId);
    const run = () => skipRecapper.handler(fakeCommand() as unknown as HandlerArg);
    const skipped = { status: "skipped", skippedUserId: "alice", recapUserId: "bob" };
    try {
      onDuty("alice");
      // It worked, but its answer was lost.
      db.skipCampaignRecapper.mockRejectedValueOnce(new Error("connection closed"));
      await run();
      onDuty("bob");
      db.skipCampaignRecapper.mockResolvedValue(skipped);
      await run();
      expect(skips()).toEqual(["alice", "alice"]);
      await run();
      expect(skips()).toEqual(["alice", "alice", "bob"]);

      db.skipCampaignRecapper.mockRejectedValueOnce(new Error("connection closed"));
      await run();
      onDuty("carol");
      vi.advanceTimersByTime(10 * 60_000);
      await run();
      expect(skips().slice(-2)).toEqual(["bob", "carol"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the caller privately when the session it would skip is over", async () => {
    db.skipCampaignRecapper.mockResolvedValue({
      status: "session-over",
      recapSessionAt: new Date("2026-12-12T23:00:00Z"),
    });
    const interaction = fakeCommand();

    await skipRecapper.handler(interaction as unknown as HandlerArg);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: expect.stringContaining("last session is over"),
      flags: MessageFlags.Ephemeral,
    });
  });
});
