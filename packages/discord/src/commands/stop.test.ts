import { EventEmitter } from "node:events";
import { MessageFlags, type Client } from "discord.js";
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
const { beginRecovery, endRecovery, stopWasAsked } = await import("../pending-recovery.ts");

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

function recoveringBot(): Client {
  const guilds = { cache: new Map([["guild-1", { id: "guild-1" }]]) };
  return Object.assign(new EventEmitter(), { guilds, user: null }) as unknown as Client;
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
      "Libby stopped recording but couldn't save the session yet. She'll keep trying, or you can run `/stop` again to retry now.",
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
    const retry = vi.fn(async () => ({ did: "closed", sessionId: "session-9" }));
    recording.getUnfinishedShutdown.mockReturnValue(retry);
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);
    vi.unstubAllEnvs();

    expect(db.getStoppedSessionWait).toHaveBeenCalledWith("session-9");
    expect(retry).toHaveBeenCalledExactlyOnceWith(true);
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: `Libby has saved the previous recording. ${words}`,
    });
  });

  it.each([
    ["nothing-open", "No recording is currently in progress."],
    [
      "unknown",
      "Libby isn't recording right now. She can't check yet whether an earlier recording is still open, but will keep trying. If she starts recording again, use `/stop` again.",
    ],
  ])("claims no recording was saved when the result is %s", async (result, reply) => {
    recording.getActiveSession.mockReturnValue(null);
    recording.getUnfinishedShutdown.mockReturnValue(vi.fn(async () => ({ did: result })));
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(reply);
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("says so when the previous recording failed", async () => {
    recording.getActiveSession.mockReturnValue(null);
    recording.getUnfinishedShutdown.mockReturnValue(
      vi.fn(async () => ({ did: "failed", sessionId: "session-9" })),
    );
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.followUp).toHaveBeenCalledWith({
      content:
        "The previous recording has stopped. Libby couldn't transcribe this session and is looking into it.",
    });
  });

  it("is remembered while recovery may still resume a recording", async () => {
    recording.getActiveSession.mockReturnValue(null);
    beginRecovery(recoveringBot());
    try {
      const interaction = fakeInteraction();
      await stop.handler(interaction as unknown as StopInteraction);

      expect(interaction.reply).toHaveBeenCalledWith({
        content: expect.stringMatching(/^Libby isn't recording right now\. She can't check yet/),
        flags: MessageFlags.Ephemeral,
      });
      const mayStop = vi.fn(async () => true);
      await expect(stopWasAsked("guild-1", "s1", mayStop)).resolves.toBe(true);
      expect(mayStop).toHaveBeenCalledWith("player-1");
    } finally {
      endRecovery("guild-1");
    }
  });

  it("says privately when retrying an unfinished shutdown fails again", async () => {
    recording.getActiveSession.mockReturnValue(null);
    recording.getUnfinishedShutdown.mockReturnValue(
      vi.fn(async () => {
        throw new Error("database still down");
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringMatching(/^Libby stopped recording but couldn't save the session yet\./),
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
  });
});
