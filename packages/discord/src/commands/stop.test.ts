import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const recording = vi.hoisted(() => ({
  getActiveSession: vi.fn(),
  getUnfinishedShutdown: vi.fn(),
}));
vi.mock("../recording.ts", () => recording);
const db = vi.hoisted(() => ({
  getCampaignMeta: vi.fn(),
  getCampaignAccess: vi.fn(),
  getStoppedSessionWait: vi.fn(),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));

const { stop } = await import("./stop.ts");

type StopInteraction = Parameters<typeof stop.handler>[0];

function fakeInteraction(guildId: string | null = "guild-1") {
  return {
    guildId,
    commandName: "stop",
    user: { id: "player-1" },
    reply: vi.fn(async () => {}),
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
    deleteReply: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  recording.getUnfinishedShutdown.mockReturnValue(null);
  db.getCampaignMeta.mockResolvedValue({
    guildId: "guild-1",
    name: "The Sunken Library",
    dmId: "dm-1",
    recordingControl: "members",
  });
  db.getCampaignAccess.mockResolvedValue({ isAdmin: false, isMember: true, canAccess: true });
  db.getStoppedSessionWait.mockResolvedValue({
    campaignId: "campaign-1",
    waits: false,
    transcribed: false,
  });
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T23:02:30Z"));
});

describe("/stop", () => {
  it("answers privately when nothing is recording", async () => {
    recording.getActiveSession.mockReturnValue(null);
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: "No recording is currently in progress.",
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("answers privately outside a server", async () => {
    const interaction = fakeInteraction(null);

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: "This command can only be used in a server.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("announces the recording length publicly", async () => {
    const end = vi.fn(async () => {});
    recording.getActiveSession.mockReturnValue({
      sessionId: "1766088000000",
      campaignId: "campaign-1",
      segmentCount: 412,
      startedAt: new Date("2026-12-18T20:00:00Z"),
      end,
    });
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    const message =
      "Recording stopped after 3h 02m. The recap will be posted here when it's ready.";
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(end).toHaveBeenCalledOnce();
    expect(interaction.followUp).toHaveBeenCalledWith({ content: message });
    expect(interaction.deleteReply).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "waits for a subscription",
      () => {},
      "Libby will keep the recording and post the recap here once this campaign has an active subscription. See <https://libby.example/campaigns/campaign-1>.",
    ],
    [
      "can't read billing",
      () => db.getStoppedSessionWait.mockRejectedValue(new Error("db down")),
      "The recap will be posted here when it's ready.",
    ],
  ])("says what happens to the recap when it %s", async (_case, arrange, words) => {
    vi.stubEnv("WEB_URL", "https://libby.example/");
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.getStoppedSessionWait.mockResolvedValue({
      campaignId: "campaign-1",
      waits: true,
      transcribed: false,
    });
    arrange();
    recording.getActiveSession.mockReturnValue({
      sessionId: "1766088000000",
      campaignId: "campaign-1",
      startedAt: new Date("2026-12-18T20:00:00Z"),
      end: vi.fn(async () => {}),
    });
    const interaction = fakeInteraction();
    await stop.handler(interaction as unknown as StopInteraction);
    vi.unstubAllEnvs();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: `Recording stopped after 3h 02m. ${words}`,
    });
    expect(db.getStoppedSessionWait).toHaveBeenCalledWith("1766088000000");
  });

  it("refuses privately, and keeps recording, when only the DM may stop", async () => {
    db.getCampaignMeta.mockResolvedValue({
      guildId: "guild-1",
      name: "The Sunken Library",
      dmId: "dm-1",
      recordingControl: "dm",
    });
    const end = vi.fn(async () => {});
    recording.getActiveSession.mockReturnValue({
      sessionId: "1766088000000",
      campaignId: "campaign-1",
      startedAt: new Date("2026-12-18T20:00:00Z"),
      end,
    });
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      "Libby only lets the DM of **The Sunken Library** stop recording.",
    );
    expect(db.getCampaignMeta).toHaveBeenCalledWith("campaign-1");
    expect(end).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("stops when Discord no longer takes an answer, as for a /stop sent during an outage", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const end = vi.fn(async () => {});
    recording.getActiveSession.mockReturnValue({
      sessionId: "1766088000000",
      campaignId: "campaign-1",
      startedAt: new Date("2026-12-18T20:00:00Z"),
      end,
    });
    const interaction = fakeInteraction();
    interaction.deferReply.mockRejectedValue(new Error("Unknown interaction"));

    await stop.handler(interaction as unknown as StopInteraction);

    expect(end).toHaveBeenCalledOnce();
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("reports a failed stop privately", async () => {
    recording.getActiveSession.mockReturnValue({
      sessionId: "1766088000000",
      campaignId: "campaign-1",
      segmentCount: 0,
      startedAt: new Date("2026-12-18T22:00:00Z"),
      end: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      "Libby stopped recording but couldn't save the session, and is looking into it. Run `/stop` again to retry; otherwise Libby will finish saving it the next time Libby restarts.",
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it.each([
    [false, "The recap will be posted here when it's ready."],
    [
      true,
      "Libby will keep the recording and post the recap here once this campaign has an active subscription. See <https://libby.example/campaigns/campaign-1>.",
    ],
  ])("retries an unfinished shutdown, and with waiting %s says so", async (waits, words) => {
    vi.stubEnv("WEB_URL", "https://libby.example/");
    db.getStoppedSessionWait.mockResolvedValue({
      campaignId: "campaign-1",
      waits,
      transcribed: false,
    });
    recording.getActiveSession.mockReturnValue(null);
    const retry = vi.fn(async () => {});
    recording.getUnfinishedShutdown.mockReturnValue({ sessionId: "session-9", retry });
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);
    vi.unstubAllEnvs();

    expect(db.getStoppedSessionWait).toHaveBeenCalledWith("session-9");
    expect(retry).toHaveBeenCalledOnce();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: `Libby has saved the previous recording. ${words}`,
    });
  });

  it("says privately when retrying an unfinished shutdown fails again", async () => {
    recording.getActiveSession.mockReturnValue(null);
    recording.getUnfinishedShutdown.mockReturnValue({
      sessionId: "session-9",
      retry: vi.fn(async () => {
        throw new Error("database still down");
      }),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringMatching(/^Libby stopped recording but couldn't save the session, and is/),
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
  });
});
