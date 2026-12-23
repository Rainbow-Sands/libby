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
    commandName: "skip-recapper",
    guildId: "guild-1",
    channelId: "channel-1",
    user: { id: "111" },
    options: { getString: () => CAMPAIGN },
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async (_: unknown) => {}),
    followUp: vi.fn(async (_: unknown) => ({ id: "m1" })),
    deleteReply: vi.fn(async () => {}),
  };
}
const run = async (interaction = fakeCommand()) => {
  await skipRecapper.handler(interaction as unknown as HandlerArg);
  return interaction;
};

const recapSessionAt = new Date("2026-12-12T23:00:00Z");
// Who is on duty, as the database has it: skipping hands it on in this order.
const rotation = ["alice", "bob", "carol", "dave"];
let onDuty = 0;
type Meant = { recapUserId: string; recapSessionAt: Date };
const skip = async (_campaign: string, _now: Date, meant?: Meant) => {
  if (!meant || meant.recapUserId === rotation[onDuty]) onDuty++;
  const skippedUserId = meant?.recapUserId ?? rotation[onDuty - 1];
  return { status: "skipped", skippedUserId, recapUserId: rotation[onDuty] };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  onDuty = 0;
  db.skipCampaignRecapper.mockReset().mockImplementation(skip);
  db.getCampaignReminder.mockImplementation(async () => ({
    recapUserId: rotation[onDuty],
    recapSessionAt,
  }));
  db.getCampaignMeta.mockResolvedValue({
    guildId: "guild-1",
    name: "Curse of Strahd",
    dmId: "dm-1",
  });
  db.getCampaignAccess.mockResolvedValue({ isMember: true });
});

describe("/skip-recapper", () => {
  it("tells the channel who takes over, and mentions only them", async () => {
    const interaction = await run();
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
      content:
        "Skipped <@alice> for this session's recap. <@bob> is on recap duty. <@alice> is first in line next session.",
      allowedMentions: { parse: [], users: ["bob"] },
    });
    expect(interaction.deleteReply).toHaveBeenCalledOnce();
  });

  it("skips nobody when the recapper changes meanwhile, and works when run again", async () => {
    db.skipCampaignRecapper.mockImplementationOnce(async () => {
      onDuty++;
      return { status: "changed" };
    });
    const first = await run();
    expect(first.followUp).not.toHaveBeenCalled();
    expect(first.editReply).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Try `/skip-recapper` again in a moment."),
    );
    const second = await run();
    expect(second.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining("Skipped <@bob>"),
    });
  });

  it("skips one person when the answer to the change is lost and it is run again", async () => {
    db.skipCampaignRecapper.mockImplementationOnce(async (...args: Parameters<typeof skip>) => {
      await skip(...args);
      throw new Error("connection closed");
    });
    const first = await run();
    expect(first.editReply).toHaveBeenCalledExactlyOnceWith(
      "Libby couldn't confirm that the recapper was skipped and is looking into it. Try `/skip-recapper` again in a moment.",
    );
    const second = await run();
    expect(second.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining("Skipped <@alice>"),
    });
    expect(rotation[onDuty]).toBe("bob");
    // The next one means whoever is on duty now.
    await run();
    expect(rotation[onDuty]).toBe("carol");
  });

  it("skips one person when Discord didn't take the answer and it is run again", async () => {
    const interaction = fakeCommand();
    interaction.editReply.mockRejectedValue(new Error("Unknown interaction"));
    await expect(run(interaction)).rejects.toThrow("Unknown interaction");
    const second = await run();
    expect(second.followUp).toHaveBeenCalledOnce();
    expect(rotation[onDuty]).toBe("bob");
  });

  it("skips nobody when Discord no longer takes an answer", async () => {
    const interaction = fakeCommand();
    interaction.deferReply.mockRejectedValue(new Error("Unknown interaction"));
    await expect(run(interaction)).rejects.toThrow();
    expect(db.skipCampaignRecapper).not.toHaveBeenCalled();
  });

  it("means whoever is on duty for a later session", async () => {
    db.skipCampaignRecapper.mockRejectedValueOnce(new Error("connection closed"));
    await run();
    const next = { recapUserId: "dave", recapSessionAt: new Date("2026-12-19T23:00:00Z") };
    db.getCampaignReminder.mockResolvedValueOnce(next);
    await run();
    expect(db.skipCampaignRecapper).toHaveBeenLastCalledWith(CAMPAIGN, expect.any(Date), next);
  });

  it("tells the caller privately when the session it would skip is over", async () => {
    db.skipCampaignRecapper.mockResolvedValue({ status: "session-over", recapSessionAt });
    const interaction = await run();
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("last session is over"),
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
  });
});
