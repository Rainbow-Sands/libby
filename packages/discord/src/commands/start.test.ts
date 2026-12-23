import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  hasOpenRecordingForGuild: vi.fn(),
  getCampaignsForGuild: vi.fn(),
  getCampaignMeta: vi.fn(),
  getCampaignAccess: vi.fn(),
  setRecordingNoticeMessage: vi.fn(async () => {}),
  getCampaignDmState: vi.fn(),
}));
const worker = vi.hoisted(() => ({
  startRecordingSession: vi.fn(),
  beginSessionShutdown: vi.fn(),
  finishSessionShutdown: vi.fn(),
}));
const session = vi.hoisted(() => ({ attachRecordingSession: vi.fn() }));

vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));
vi.mock("@rainbot/worker", () => worker);
vi.mock("../session.ts", () => session);
vi.mock("../env.ts", () => ({ WEB_URL: "https://libby.example/" }));

const { start } = await import("./start.ts");

// Records the order of every Discord response and database call.
const calls: string[] = [];

function fakeInteraction() {
  const voiceChannel = { id: "voice-1", name: "Tavern" };
  return {
    guildId: "guild-1",
    channelId: "text-1",
    client: {},
    user: { id: "user-1" },
    options: { getString: () => "campaign-1" },
    guild: {
      voiceStates: { cache: new Map([["user-1", { channelId: "voice-1" }]]) },
      channels: { cache: new Map([["voice-1", voiceChannel]]) },
    },
    commandName: "start",
    deferReply: vi.fn(async () => {
      calls.push("deferReply");
    }),
    reply: vi.fn(async (content: unknown) => {
      calls.push(`reply:${String(content)}`);
    }),
    editReply: vi.fn(async (content: unknown) => {
      calls.push(`editReply:${String(content)}`);
    }),
    followUp: vi.fn(async (options: { content?: string }) => {
      calls.push(`followUp:${options.content ?? "notice"}`);
      return { id: "notice-1" };
    }),
    deleteReply: vi.fn(async () => {
      calls.push("deleteReply");
    }),
  };
}

type StartInteraction = Parameters<typeof start.handler>[0];

let recordingControl: "members" | "dm" = "members";
function dmState(overrides: Record<string, unknown> = {}) {
  return {
    dm: { id: "dm-1", username: "Morgan" },
    trial: { limit: 0, used: 0, remaining: 0 },
    onTrial: false,
    canRun: true,
    pausedFor: null,
    ...overrides,
  };
}

beforeEach(() => {
  calls.length = 0;
  vi.clearAllMocks();
  session.attachRecordingSession.mockReset();
  db.hasOpenRecordingForGuild.mockImplementation(async () => {
    calls.push("hasOpenRecordingForGuild");
    return false;
  });
  db.getCampaignsForGuild.mockImplementation(async () => {
    calls.push("getCampaignsForGuild");
    return [{ id: "campaign-1", name: "Mirrorways" }];
  });
  db.getCampaignMeta.mockImplementation(async () => {
    calls.push("getCampaignMeta");
    return { guildId: "guild-1", name: "The Sunken Library", dmId: "dm-1", recordingControl };
  });
  db.getCampaignAccess.mockImplementation(async () => ({
    isAdmin: false,
    isMember: true,
    canAccess: true,
  }));
  recordingControl = "members";
  db.getCampaignDmState.mockResolvedValue(dmState());
  worker.startRecordingSession.mockImplementation(async () => {
    calls.push("startRecordingSession");
    return "run-1";
  });
});

describe("/start", () => {
  it("defers privately before any database work and announces success publicly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T23:32:00Z"));
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);
    vi.useRealTimers();

    expect(calls[0]).toBe("deferReply");
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(calls.slice(1, 5)).toEqual([
      "hasOpenRecordingForGuild",
      "getCampaignsForGuild",
      "getCampaignMeta",
      "startRecordingSession",
    ]);
    expect(calls.slice(-3)).toEqual([
      "editReply:[object Object]",
      "followUp:notice",
      "deleteReply",
    ]);
    const sessionId = String(worker.startRecordingSession.mock.calls[0][0].id);
    // A follow-up without flags is public.
    expect(interaction.followUp).toHaveBeenCalledWith({
      embeds: [
        {
          color: 0xd83c3e,
          title: "Libby is recording",
          fields: [
            { name: "Campaign", value: "The Sunken Library", inline: true },
            { name: "Voice channel", value: "<#voice-1>", inline: true },
            { name: "Started by", value: "<@user-1> at <t:1797636720:t>", inline: true },
          ],
        },
      ],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              custom_id: `stop-recording:${sessionId}`,
              style: 4,
              label: "Stop recording",
              disabled: false,
            },
            {
              type: 2,
              style: 5,
              label: "Live transcript",
              url: `https://libby.example/campaigns/campaign-1/sessions/${sessionId}`,
            },
          ],
        },
      ],
      allowedMentions: { parse: [] },
    });
    expect(db.setRecordingNoticeMessage).toHaveBeenCalledWith("run-1", "notice-1");
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("refuses a player privately when only the DM may record", async () => {
    recordingControl = "dm";
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(calls[0]).toBe("deferReply");
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      "Libby only lets the DM of **The Sunken Library** start recording.",
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("refuses someone outside the campaign privately", async () => {
    db.getCampaignAccess.mockResolvedValue({ isAdmin: false, isMember: false, canAccess: false });
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      "Libby only lets the DM and players of **The Sunken Library** start recording.",
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("answers a validation failure privately by editing the deferred reply", async () => {
    db.getCampaignsForGuild.mockResolvedValue([]);
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(calls[0]).toBe("deferReply");
    expect(interaction.editReply).toHaveBeenCalledWith(
      "That campaign does not exist in this server.",
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("answers outside a server privately", async () => {
    const interaction = { ...fakeInteraction(), guildId: null };

    await start.handler(interaction as unknown as StartInteraction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: "This command can only be used in a server.",
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.deferReply).not.toHaveBeenCalled();
  });

  it("closes the new session when joining the voice channel fails", async () => {
    worker.beginSessionShutdown.mockImplementation(async () => {
      calls.push("beginSessionShutdown");
    });
    worker.finishSessionShutdown.mockImplementation(async () => {
      calls.push("finishSessionShutdown");
    });
    const failure = new Error("could not join");
    session.attachRecordingSession.mockImplementation(() => {
      throw failure;
    });
    const interaction = fakeInteraction();

    await expect(start.handler(interaction as unknown as StartInteraction)).rejects.toBe(failure);

    expect(calls.slice(-2)).toEqual(["beginSessionShutdown", "finishSessionShutdown"]);
    expect(worker.beginSessionShutdown).toHaveBeenCalledWith(expect.any(String), "run-1");
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it.each([
    ["subscription_ended", "renew", "renews"],
    ["credit_ended", "renew", "renews"],
    ["credit_ended", "subscribe", "subscribes"],
    ["trial_used", "subscribe", "subscribes"],
    ["not_subscribed", "subscribe", "subscribes"],
  ])("refuses privately while paused for %s (%s), naming the DM", async (reason, action, until) => {
    db.getCampaignDmState.mockResolvedValue(
      dmState({
        canRun: false,
        pausedFor: { reason, action },
        trial: { limit: 3, used: 5, remaining: 0 },
      }),
    );
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining(
        `Libby has paused recording for **Mirrorways** until Morgan ${until}. `,
      ),
    );
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it.each([
    [
      "subscription_ended",
      "renew",
      "Your Libby subscription has ended, so recording is paused for **Mirrorways**. Nothing has been deleted. Renew at <https://libby.example/account> and she'll pick up right where you left off.",
    ],
    [
      "credit_ended",
      "renew",
      "Your Libby credit has run out, so recording is paused for **Mirrorways**. Nothing has been deleted. Renew your subscription at <https://libby.example/account> and she'll pick up right where you left off.",
    ],
    [
      "credit_ended",
      "subscribe",
      "Your Libby credit has run out, so recording is paused for **Mirrorways**. Nothing has been deleted. Subscribe at <https://libby.example/run-a-game> and she'll pick up right where you left off.",
    ],
    [
      "not_subscribed",
      "subscribe",
      "You don't have a Libby subscription, so recording is paused for **Mirrorways**. Nothing has been deleted. Subscribe at <https://libby.example/run-a-game> and she'll pick up right where you left off.",
    ],
  ])("tells the DM why when paused for %s (%s)", async (reason, action, words) => {
    vi.stubEnv("WEB_URL", "https://libby.example/");
    db.getCampaignDmState.mockResolvedValue(
      dmState({
        dm: { id: "user-1", username: "Morgan" },
        canRun: false,
        pausedFor: { reason, action },
      }),
    );
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);
    vi.unstubAllEnvs();

    expect(interaction.editReply).toHaveBeenCalledWith(words);
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("tells the DM their trial is used up", async () => {
    db.getCampaignDmState.mockResolvedValue(
      dmState({
        dm: { id: "user-1", username: "Morgan" },
        canRun: false,
        pausedFor: { reason: "trial_used", action: "subscribe" },
        trial: { limit: 3, used: 3, remaining: 0 },
      }),
    );
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringMatching(/^You've used your 3 free sessions, so Libby has paused recording/),
    );
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("counts down the trial in the public announcement", async () => {
    db.getCampaignDmState.mockResolvedValue(
      dmState({ onTrial: true, trial: { limit: 3, used: 1, remaining: 2 } }),
    );
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [
          expect.objectContaining({
            description: expect.stringMatching(
              /^Libby's free trial: 1 free session left after this one\.$/,
            ),
          }),
        ],
      }),
    );
  });

  it("says when this is the trial's last session", async () => {
    db.getCampaignDmState.mockResolvedValue(
      dmState({ onTrial: true, trial: { limit: 3, used: 2, remaining: 1 } }),
    );
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [
          expect.objectContaining({
            description: expect.stringMatching(/^This is the last session of Libby's free trial\./),
          }),
        ],
      }),
    );
  });
});
