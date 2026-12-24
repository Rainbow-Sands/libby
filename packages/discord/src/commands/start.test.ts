import { EventEmitter } from "node:events";
import { MessageFlags, type Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getRecoverableSessionsForGuild: vi.fn(async () => []),
  RecordingAlreadyOpenError: class extends Error {},
  getCampaignsForGuild: vi.fn(),
  getCampaignMeta: vi.fn(),
  getCampaignRoleHolders: vi.fn(),
  setRecordingNoticeMessage: vi.fn(async () => {}),
  audioLimit: () => ({ days: null, problem: null }),
  getCampaignDmState: vi.fn(),
}));
const worker = vi.hoisted(() => ({ startRecordingSession: vi.fn() }));
vi.mock("../clip-folder.ts", () => ({ nameRecordingsDisk: () => "disk-1" }));
const failedStart = vi.hoisted(() => ({
  closeFailedStart: vi.fn(),
  forgetFailedStart: vi.fn(),
  noteFailedStart: vi.fn(),
  retryFailedStarts: vi.fn(),
}));
const session = vi.hoisted(() => ({ attachRecordingSession: vi.fn() }));

vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));
vi.mock("@rainbot/worker", () => worker);
vi.mock("../session.ts", () => session);
vi.mock("../failed-start.ts", () => failedStart);
const notice = vi.hoisted(() => ({ closeRecordingNotice: vi.fn(async () => true) }));
vi.mock("../recording-notice.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../recording-notice.ts")>()),
  ...notice,
}));
const report = vi.hoisted(() => ({ reportOutcome: vi.fn(async () => {}) }));
vi.mock("../stop-report.ts", () => report);
vi.mock("../env.ts", () => ({ WEB_URL: "https://libby.example/" }));

const { start } = await import("./start.ts");
const { beginRecovery, endRecovery, firstTryDone, keepTrying } =
  await import("../pending-recovery.ts");
const { setActiveSession, wasStartedHere } = await import("../recording.ts");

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
  db.getCampaignsForGuild.mockImplementation(async () => {
    calls.push("getCampaignsForGuild");
    return [{ id: "campaign-1", name: "Mirrorways" }];
  });
  db.getCampaignMeta.mockImplementation(async () => {
    calls.push("getCampaignMeta");
    return { guildId: "guild-1", name: "The Sunken Library", dmId: "dm-1", recordingControl };
  });
  db.getCampaignRoleHolders.mockResolvedValue({ memberIds: ["player-1", "user-1"], adminIds: [] });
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
    expect(calls.slice(1, 4)).toEqual([
      "getCampaignsForGuild",
      "getCampaignMeta",
      "startRecordingSession",
    ]);
    expect(calls.slice(-3)).toEqual([
      "editReply:Libby started recording **The Sunken Library** in <#voice-1> at <t:1797636720:t>. `/stop` ends the recording.",
      "followUp:notice",
      "deleteReply",
    ]);
    const sessionId = String(worker.startRecordingSession.mock.calls[0][0].id);
    expect(worker.startRecordingSession.mock.calls[0][0].recordingsDisk).toBe("disk-1");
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
    expect(db.setRecordingNoticeMessage).toHaveBeenCalledWith(
      worker.startRecordingSession.mock.calls[0][0].runId,
      "notice-1",
      undefined,
    );
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("lets recovery deal with an earlier recording first, at once", async () => {
    const guilds = { cache: new Map([["guild-1", { id: "guild-1" }]]) };
    beginRecovery(Object.assign(new EventEmitter(), { guilds, user: null }) as unknown as Client);
    void keepTrying("guild-1", [600_000], async () => {
      calls.push("recovered");
      return true;
    });
    firstTryDone("guild-1");
    try {
      await start.handler(fakeInteraction() as unknown as StartInteraction);
    } finally {
      endRecovery("guild-1");
    }
    expect(calls.slice(0, 3)).toEqual(["deferReply", "recovered", "getCampaignsForGuild"]);
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("is known as this process's own before its row is written", async () => {
    worker.startRecordingSession.mockImplementation(async ({ id }: { id: string }) => {
      expect(wasStartedHere(id)).toBe(true);
      return "run-1";
    });
    await start.handler(fakeInteraction() as unknown as StartInteraction);
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it.each([
    ["its name", "mirrorways"],
    ["none at all", null],
  ])("records the campaign it is given %s for", async (_what, asked) => {
    const interaction = fakeInteraction();
    // As discord.js does it: an option that is asked for as required throws
    // when it was left out.
    interaction.options = {
      getString: (_name: string, required = false) => {
        if (asked === null && required) throw new TypeError("Required option not found");
        return asked;
      },
    } as never;
    await start.handler(interaction as unknown as StartInteraction);
    expect(worker.startRecordingSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ campaignId: "campaign-1" }),
    );
    // Who may start is checked for that campaign.
    expect(db.getCampaignRoleHolders).toHaveBeenCalledWith("campaign-1");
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
    db.getCampaignRoleHolders.mockResolvedValue({ memberIds: [], adminIds: [] });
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
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        "No campaign is linked to this server yet. A DM can link theirs with `/link-campaign`, and then Libby can record it.",
      allowedMentions: { parse: [] },
    });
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

  // Libby records by then, so nothing may say that /start failed.
  // But nobody may be recorded without being told.
  it("tells the channel itself when only the answer can't be sent", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    session.attachRecordingSession.mockImplementation((...args: unknown[]) =>
      setActiveSession("guild-1", { sessionId: args[4], lastedMs: () => 0 } as never),
    );
    const interaction = fakeInteraction();
    interaction.editReply.mockRejectedValue(new Error("Discord is down"));
    const send = vi.fn(async (_: unknown) => ({ id: "notice-2" }));
    const fetch = vi.fn(async (_: string) => ({ isSendable: () => true, send }));
    interaction.client = { channels: { fetch } };

    try {
      await start.handler(interaction as unknown as StartInteraction);
      await vi.waitFor(() => expect(db.setRecordingNoticeMessage).toHaveBeenCalled());
    } finally {
      setActiveSession("guild-1", null);
    }

    expect(failedStart.closeFailedStart).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith("text-1");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ title: "Libby is recording" })],
      }),
    );
    expect(db.setRecordingNoticeMessage).toHaveBeenCalledWith(
      expect.any(String),
      "notice-2",
      undefined,
    );
  });

  it("closes the notice of a recording that ended before the notice was posted", async () => {
    session.attachRecordingSession.mockImplementation((...args: unknown[]) =>
      setActiveSession("guild-1", {
        sessionId: args[4],
        closed: Promise.resolve("recap"),
        settled: Promise.resolve(null),
        lastedMs: () => 0,
        stopTold: () => false,
      } as never),
    );
    // While /start waits for billing.
    db.getCampaignDmState.mockImplementation(async () => {
      setActiveSession("guild-1", null);
      return dmState();
    });
    const interaction = fakeInteraction();
    await start.handler(interaction as unknown as StartInteraction);
    await vi.waitFor(() => expect(report.reportOutcome).toHaveBeenCalled());

    expect(interaction.followUp).toHaveBeenCalledOnce();
    const { id: sessionId, runId } = worker.startRecordingSession.mock.calls[0][0];
    expect(notice.closeRecordingNotice).toHaveBeenCalledExactlyOnceWith(
      interaction.client,
      runId,
      "Libby is saving the audio.",
      { durationMs: 0, onlyIfSaying: [] },
    );
    expect(report.reportOutcome).toHaveBeenCalledExactlyOnceWith(
      interaction.client,
      { runId, sessionId },
      "recap",
      { durationMs: 0 },
    );
  });

  // Billing never refuses a recording; it only adds a line about the recap.
  it.each([
    ["subscription_ended", "renew"],
    ["credit_ended", "renew"],
    ["credit_ended", "subscribe"],
    ["trial_used", "subscribe"],
    ["not_subscribed", "subscribe"],
    ["free_access_ended", "subscribe"],
    ["credit_revoked", "subscribe"],
    [null, "subscribe"],
  ])("records all the same with %s (%s), saying the recap waits", async (reason, action) => {
    vi.stubEnv("WEB_URL", "https://libby.example/");
    db.getCampaignDmState.mockResolvedValue(
      dmState({
        canRun: false,
        pausedFor: { reason, action },
        trial: { limit: 3, used: 5, remaining: 0 },
      }),
    );
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);
    vi.unstubAllEnvs();

    expect(worker.startRecordingSession).toHaveBeenCalledOnce();
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [
          expect.objectContaining({
            title: "Libby is recording",
            description:
              "Libby will record this session as usual. The recap will wait until this campaign has an active subscription. See <https://libby.example/campaigns/campaign-1>.",
          }),
        ],
        components: [
          expect.objectContaining({
            components: [expect.anything(), expect.objectContaining({ label: "Session page" })],
          }),
        ],
      }),
    );
  });

  it("records when billing can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.getCampaignDmState.mockRejectedValue(new Error("db down"));
    const interaction = fakeInteraction();
    await start.handler(interaction as unknown as StartInteraction);
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(interaction.followUp).toHaveBeenCalledOnce();
  });

  it("is recording before billing answers, and doesn't wait for one that never does", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    let recordingFirst = false;
    db.getCampaignDmState.mockImplementation(() => {
      recordingFirst = session.attachRecordingSession.mock.calls.length === 1;
      return new Promise(() => {});
    });
    const interaction = fakeInteraction();
    const handled = start.handler(interaction as unknown as StartInteraction);
    await vi.advanceTimersByTimeAsync(3000);
    await handled;
    vi.useRealTimers();
    expect(recordingFirst).toBe(true);
    expect(interaction.followUp).toHaveBeenCalledOnce();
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
            description: expect.stringMatching(
              /^This is the last session of Libby's free trial\. Subscribe at .* to keep the recaps coming\.$/,
            ),
          }),
        ],
      }),
    );
  });
});
