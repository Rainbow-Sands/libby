import { EventEmitter } from "node:events";
import {
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
  Status,
  type Client,
} from "discord.js";
import type { StartEnd } from "../start-attempt.ts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const db = vi.hoisted(() => ({
  getRecoverableSessionsForGuild: vi.fn(async (): Promise<unknown[]> => []),
  isRecordedElsewhere: vi.fn(async () => false),
  RecordingAlreadyOpenError: class extends Error {},
  RecordingIdUsedError: class extends Error {},
  isRecordingOpen: vi.fn(async () => false),
  getCampaignsForGuild: vi.fn(),
  getCampaignMeta: vi.fn(),
  getCampaignRoleHolders: vi.fn(),
  setRecordingNoticeMessage: vi.fn(async () => {}),
  audioLimit: () => ({ days: null, problem: null }),
  getCampaignDmState: vi.fn(),
}));
const worker = vi.hoisted(() => ({ startRecordingSession: vi.fn() }));
const clipFolder = vi.hoisted(() => ({ nameRecordingsDisk: vi.fn(() => "disk-1") }));
vi.mock("../clip-folder.ts", () => clipFolder);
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
  isDatabaseUnreachable: (await importOriginal<typeof import("@rainbot/db")>())
    .isDatabaseUnreachable,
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
// The disk is real, and most tests here drive the time.
const folders = vi.hoisted(() => ({ pickRecordingsDir: vi.fn() }));
vi.mock("../folder-choice.ts", async (importOriginal) => {
  const { recordingsDir } = await import("../recordings-dir.ts");
  folders.pickRecordingsDir.mockImplementation(async () => recordingsDir());
  return { ...(await importOriginal<typeof import("../folder-choice.ts")>()), ...folders };
});
const check = vi.hoisted(() => ({ checkRecordingsFolder: vi.fn(async () => {}) }));
vi.mock("../recordings-check.ts", () => check);

const {
  ENDED_REPLIES,
  FULL_REPLY,
  JOINING_REPLY,
  NO_FOLDER_REPLY,
  NOT_ALLOWED_REPLY,
  SLOW_JOIN_MS,
  SLOW_JOIN_PUBLIC_MS,
  start,
  stillJoiningMessage,
  WAITING_REPLY,
} = await import("./start.ts");
const { NoRecordingsDirError } = await import("../folder-choice.ts");
const { endStarts, SLOW_ANSWER_MS, START_WAIT_MS, startsUnderWay } =
  await import("../start-attempt.ts");
const { beginRecovery, endRecovery, firstTryDone, keepTrying } =
  await import("../pending-recovery.ts");
const { setActiveSession, wasStartedHere } = await import("../recording.ts");

// Records the order of every Discord response and database call.
const calls: string[] = [];

function fakeInteraction() {
  const channels = { cache: new Map<string, unknown>() };
  const guild = {
    id: "guild-1",
    voiceStates: { cache: new Map([["user-1", { channelId: "voice-1" }]]) },
    channels,
  };
  const members = new Map([["user-1", { user: { bot: false } }]]);
  channels.cache.set("voice-1", { id: "voice-1", name: "Tavern", guild, members });
  return {
    guildId: "guild-1",
    channelId: "text-1",
    client: new EventEmitter(),
    user: { id: "user-1" },
    options: { getString: () => "campaign-1" },
    guild,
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
  it("records in the fallback folder when that is the one that works", async () => {
    folders.pickRecordingsDir.mockResolvedValueOnce("/fallback");
    await start.handler(fakeInteraction() as unknown as StartInteraction);
    const { sessionDir, id } = worker.startRecordingSession.mock.calls[0][0];
    expect(sessionDir).toBe(`/fallback/guild-1/${id}`);
    expect(clipFolder.nameRecordingsDisk).toHaveBeenCalledWith("/fallback");
    expect(session.attachRecordingSession.mock.calls[0]).toContain(sessionDir);
  });

  it("opens no session when no folder takes audio, and says so", async () => {
    folders.pickRecordingsDir.mockRejectedValueOnce(new NoRecordingsDirError("none"));
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    const interaction = fakeInteraction();
    await start.handler(interaction as unknown as StartInteraction);
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content:
          "Libby can't save audio right now, so she didn't start recording. Nothing was recorded. She's looking into it. Please try `/start` again later.",
      }),
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(check.checkRecordingsFolder).toHaveBeenCalled();
  });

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
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "Libby only lets the DM of **The Sunken Library** start recording.",
      allowedMentions: { parse: [] },
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("refuses someone outside the campaign privately", async () => {
    db.getCampaignRoleHolders.mockResolvedValue({ memberIds: [], adminIds: [] });
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "Libby only lets the DM and players of **The Sunken Library** start recording.",
      allowedMentions: { parse: [] },
    });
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
      setActiveSession("guild-1", {
        sessionId: args[4],
        inVoice: true,
        joined: Promise.resolve(null),
        lastedMs: () => 0,
      } as never),
    );
    const interaction = fakeInteraction();
    interaction.editReply.mockRejectedValue(new Error("Discord is down"));
    const send = vi.fn(async (_: unknown) => ({ id: "notice-2" }));
    const fetch = vi.fn(async (_: string) => ({ isSendable: () => true, send }));
    interaction.client = Object.assign(new EventEmitter(), { channels: { fetch } });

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
        inVoice: true,
        joined: Promise.resolve(null),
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

const emit = (interaction: ReturnType<typeof fakeInteraction>, event: string, ...args: unknown[]) =>
  (interaction.client as EventEmitter).emit(event, ...args);
const members = (interaction: ReturnType<typeof fakeInteraction>) =>
  (interaction.guild.channels.cache.get("voice-1") as { members: Map<string, unknown> }).members;

describe("/start while the database is away", () => {
  const away = () => {
    db.getCampaignsForGuild.mockRejectedValue(
      Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    );
  };
  const back = () =>
    db.getCampaignsForGuild.mockResolvedValue([{ id: "campaign-1", name: "Mirrorways" }]);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    away();
  });
  afterEach(() => {
    vi.useRealTimers();
    // Nothing is left that could still end or begin a recording.
    expect(endStarts("guild-1", "stopped")).toBe(false);
  });

  async function wait() {
    const interaction = fakeInteraction();
    const running = start.handler(interaction as unknown as StartInteraction);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(WAITING_REPLY);
    return { interaction, running };
  }

  it("says that nothing is recorded yet, and records once it is back", async () => {
    const { interaction, running } = await wait();
    back();
    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(worker.startRecordingSession).toHaveBeenCalledOnce();
    // The public notice, and nothing that says it failed.
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ embeds: expect.any(Array) }),
    );
  });

  it("chooses the folder once for all its tries, as a session's files stay together", async () => {
    folders.pickRecordingsDir.mockClear();
    folders.pickRecordingsDir.mockResolvedValueOnce("/fallback");
    const { running } = await wait();
    back();
    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    expect(folders.pickRecordingsDir).toHaveBeenCalledOnce();
    expect(db.getCampaignsForGuild.mock.calls.length).toBeGreaterThan(1);
    expect(worker.startRecordingSession.mock.calls[0]![0].sessionDir).toMatch(/^\/fallback\//);
  });

  it("gives up after two minutes, and says again that nothing was recorded", async () => {
    const { interaction, running } = await wait();
    await vi.advanceTimersByTimeAsync(START_WAIT_MS - 5_001);
    expect(interaction.followUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
      content: ENDED_REPLIES.away,
      flags: MessageFlags.Ephemeral,
    });
    back();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(startsUnderWay("guild-1")).toEqual([]);
  });

  it.each<[StartEnd, string, (interaction: ReturnType<typeof fakeInteraction>) => void]>([
    ["stopped", "someone uses /stop", () => endStarts("guild-1", "stopped")],
    [
      "empty",
      "the voice channel empties, though people come back",
      (interaction) => {
        members(interaction).clear();
        emit(interaction, "voiceStateUpdate", {}, { guild: { id: "guild-1" } });
        members(interaction).set("user-2", { user: { bot: false } });
      },
    ],
    ["removed", "someone disconnects Libby", () => endStarts("guild-1", "removed")],
    [
      "gone",
      "Libby is removed from the server",
      (interaction) => emit(interaction, "guildDelete", { id: "guild-1" }),
    ],
  ])("ends as %s when %s", async (reason, _how, end) => {
    const { interaction, running } = await wait();
    back();
    end(interaction);
    // At once, not at the next try.
    await running;
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
      content: ENDED_REPLIES[reason],
      flags: MessageFlags.Ephemeral,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });

  it("doesn't count bots as people in the voice channel", async () => {
    const { interaction, running } = await wait();
    members(interaction).set("music", { user: { bot: true } });
    members(interaction).delete("user-1");
    emit(interaction, "voiceStateUpdate", {}, { guild: { id: "guild-1" } });
    await running;
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: ENDED_REPLIES.empty }),
    );
  });

  it("listens to Discord once, however many wait", async () => {
    const shared = fakeInteraction();
    const all = Array.from({ length: 12 }, () => {
      const interaction = Object.assign(fakeInteraction(), {
        client: shared.client,
        guild: shared.guild,
      });
      return start.handler(interaction as unknown as StartInteraction);
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(startsUnderWay("guild-1")).toHaveLength(12);
    expect(shared.client.listenerCount("voiceStateUpdate")).toBe(1);
    expect(shared.client.listenerCount("guildDelete")).toBe(1);
    members(shared).clear();
    emit(shared, "voiceStateUpdate", {}, { guild: { id: "guild-1" } });
    await Promise.all(all);
  });

  it("says that it ended only after the message about waiting, which it then removes", async () => {
    const { promise: posted, resolve: post } = Promise.withResolvers<void>();
    const interaction = fakeInteraction();
    interaction.editReply.mockReturnValue(posted);
    const running = start.handler(interaction as unknown as StartInteraction);
    await vi.advanceTimersByTimeAsync(0);
    endStarts("guild-1", "stopped");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(interaction.followUp).not.toHaveBeenCalled();
    post();
    await running;
    expect(interaction.followUp).toHaveBeenCalledOnce();
    expect(interaction.deleteReply).toHaveBeenCalledOnce();
    expect(calls.slice(-2)).toEqual([`followUp:${ENDED_REPLIES.stopped}`, "deleteReply"]);
  });

  it.each([
    ["nothing", false],
    ["a session whose answer was lost", true],
  ])("closes %s when another process records there", async (_what, lost) => {
    back();
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { id: "1", runId: "run-1", status: "recording" },
    ]);
    db.isRecordedElsewhere.mockResolvedValue(true);
    onTestFinished(() => {
      db.getRecoverableSessionsForGuild.mockResolvedValue([]);
      db.isRecordedElsewhere.mockResolvedValue(false);
    });
    const { RecordingAlreadyOpenError } = await import("@rainbot/db");
    worker.startRecordingSession.mockRejectedValue(new RecordingAlreadyOpenError("guild-1"));
    if (lost) {
      worker.startRecordingSession.mockRejectedValueOnce(
        Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
      );
    }
    const interaction = fakeInteraction();
    const running = start.handler(interaction as unknown as StartInteraction);
    await vi.advanceTimersByTimeAsync(5_000);
    await running;
    expect(JSON.stringify(interaction.editReply.mock.lastCall)).toContain(
      "A recording has already started",
    );
    expect(failedStart.closeFailedStart).toHaveBeenCalledTimes(lost ? 1 : 0);
    expect(failedStart.forgetFailedStart).toHaveBeenCalledTimes(lost ? 0 : 1);
  });

  const stopBy = (userId: string) => startsUnderWay("guild-1")[0]!.stop(userId);

  it("ends by anyone's /stop, as nobody can be checked, also one from before it waited", async () => {
    const interaction = fakeInteraction();
    const running = start.handler(interaction as unknown as StartInteraction);
    // Before anything was waited for.
    const stopped = stopBy("a-stranger");
    await vi.advanceTimersByTimeAsync(0);
    await running;
    await expect(stopped).resolves.toBe("stopped");
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(ENDED_REPLIES.stopped);

    const { running: next } = await wait();
    await expect(stopBy("a-stranger")).resolves.toBe("stopped");
    await next;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });

  it("goes by who may stop it once that was read, though the database is away again", async () => {
    back();
    const lost = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    worker.startRecordingSession.mockRejectedValue(lost);
    const { running } = await wait();
    const refused = stopBy("a-stranger");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(startsUnderWay("guild-1")).toHaveLength(1);
    await expect(stopBy("player-1")).resolves.toBe("stopped");
    await running;
    await expect(refused).resolves.toBe("stopped");
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });

  it("carries on when only some leave, or something happens in another server", async () => {
    const { interaction, running } = await wait();
    members(interaction).set("user-2", { user: { bot: false } });
    members(interaction).delete("user-1");
    emit(interaction, "voiceStateUpdate", {}, { guild: { id: "guild-1" } });
    emit(interaction, "guildDelete", { id: "guild-2" });
    endStarts("guild-2", "stopped");
    back();
    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("counts the two minutes from the command when the database never answers", async () => {
    db.getCampaignsForGuild.mockReturnValue(new Promise(() => {}));
    const interaction = fakeInteraction();
    const running = start.handler(interaction as unknown as StartInteraction);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_MS - 1);
    expect(interaction.editReply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(WAITING_REPLY);
    await vi.advanceTimersByTimeAsync(START_WAIT_MS - SLOW_ANSWER_MS);
    await running;
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: ENDED_REPLIES.away }),
    );
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });

  it("goes by time passed, not the clock, for the two minutes", async () => {
    const { interaction, running } = await wait();
    vi.setSystemTime(Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(interaction.followUp).not.toHaveBeenCalled();
    const tries = db.getCampaignsForGuild.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    // Nor does she hurry.
    expect(db.getCampaignsForGuild.mock.calls.length - tries).toBeLessThan(3);
    back();
    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("tells a second /start the same while the first one waits, and starts one", async () => {
    const first = await wait();
    const second = await wait();
    const running = {
      sessionId: "1",
      inVoice: true,
      joined: Promise.resolve(null),
      lastedMs: () => 0,
      isWaiting: () => false,
      control: { record: () => null },
    } as never;
    session.attachRecordingSession.mockImplementation(() => setActiveSession("guild-1", running));
    back();
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([first.running, second.running]);
    setActiveSession("guild-1", null);
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    const alreadyRecording = [first, second].filter(({ interaction }) =>
      interaction.editReply.mock.calls.some(([reply]) =>
        JSON.stringify(reply).includes("A recording has already started"),
      ),
    );
    expect(alreadyRecording).toHaveLength(1);
  });

  it("tries once more to say that nothing was recorded, then logs it", async () => {
    const { interaction, running } = await wait();
    interaction.followUp.mockRejectedValue(new Error("Discord is away"));
    endStarts("guild-1", "stopped");
    await running;
    expect(interaction.followUp).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenLastCalledWith(
      "[start] could not say that nothing was recorded:",
      expect.any(Error),
    );
    // Better than nothing at all.
    expect(interaction.deleteReply).not.toHaveBeenCalled();
  });

  it("keeps the last message when the one about waiting couldn't be posted", async () => {
    const interaction = fakeInteraction();
    interaction.editReply.mockRejectedValue(new Error("Discord is away"));
    const running = start.handler(interaction as unknown as StartInteraction);
    await vi.advanceTimersByTimeAsync(START_WAIT_MS);
    await running;
    expect(interaction.followUp).toHaveBeenCalledOnce();
    // Discord made the follow-up the answer to the command.
    expect(interaction.deleteReply).not.toHaveBeenCalled();
  });

  it("never records when it is stopped while the session is being saved", async () => {
    back();
    worker.startRecordingSession.mockImplementation(async () => {
      endStarts("guild-1", "stopped");
      return "run-1";
    });
    const interaction = fakeInteraction();
    await start.handler(interaction as unknown as StartInteraction);
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(failedStart.closeFailedStart).toHaveBeenCalledOnce();
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(ENDED_REPLIES.stopped);
    expect(interaction.followUp).not.toHaveBeenCalled();
  });
});

const ask = (people: string) =>
  `Libby is already recording **Tale** in this server. To record **Storm**, ask ${people} of **Tale** to use \`/stop\` first.`;

describe("/start while another campaign is being recorded", () => {
  const STORM = "campaign-2";
  let holders: Record<string, string[]>;
  let control: "members" | "dm";
  let sees: boolean | null;

  async function tryStart(campaignId: string | null = STORM) {
    const interaction = fakeInteraction();
    interaction.options.getString = () => campaignId as never;
    interaction.guild.channels.cache.set("voice-9", {
      id: "voice-9",
      name: "Cellar",
      permissionsFor: () => (sees === null ? null : { has: () => sees }),
    } as never);
    await start.handler(interaction as unknown as StartInteraction);
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
    const reply: unknown = interaction.editReply.mock.calls.at(-1)![0];
    return (reply as { content?: string }).content ?? reply;
  }

  beforeEach(() => {
    holders = { "campaign-1": ["alice"], [STORM]: ["user-1"] };
    control = "members";
    sees = true;
    db.getCampaignsForGuild.mockResolvedValue([
      { id: "campaign-1", name: "Tale" },
      { id: STORM, name: "Storm" },
    ]);
    db.getCampaignMeta.mockResolvedValue({
      name: "Storm",
      dmId: null,
      recordingControl: "members",
    });
    db.getCampaignRoleHolders.mockImplementation(async (id: string) => ({
      memberIds: holders[id],
      adminIds: [],
    }));
    const record = () => ({
      campaignName: "Tale",
      control,
      dmId: "dm-1",
      memberIds: new Set(holders["campaign-1"]),
      adminIds: new Set<string>(),
    });
    setActiveSession("guild-1", {
      sessionId: "s1",
      campaignId: "campaign-1",
      inVoice: true,
      voiceChannelId: () => "voice-9",
      isWaiting: () => false,
      control: { record },
    } as never);
  });
  afterEach(() => setActiveSession("guild-1", null));

  it("waits for the database like any other when that recording ends meanwhile", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const campaigns = [{ id: STORM, name: "Storm" }];
    db.getCampaignsForGuild.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(campaigns), 8_000)),
    );
    const interaction = fakeInteraction();
    interaction.options.getString = () => STORM;
    const running = start.handler(interaction as unknown as StartInteraction);
    await vi.advanceTimersByTimeAsync(1_000);
    setActiveSession("guild-1", null);
    await vi.advanceTimersByTimeAsync(30_000);
    await running;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("says which one, and that they can stop it, whether or not they see the channel", async () => {
    holders["campaign-1"]!.push("user-1");
    sees = false;
    expect(await tryStart()).toBe(
      "Libby is already recording **Tale** in this server. To record **Storm**, use `/stop` first.",
    );
  });

  it("says who can stop it", async () => {
    expect(await tryStart()).toBe(ask("the DM or a player"));
    // A player may not then.
    control = "dm";
    holders["campaign-1"]!.push("user-1");
    expect(await tryStart()).toBe(ask("the DM"));
  });

  // Which campaign was meant makes no difference then.
  it.each([null, "Strom", "campaign-9"])(
    "says only that there is one for campaign %s",
    async (asked) => {
      expect(await tryStart(asked)).toBe(
        "A recording has already started in this server. To record something else, use `/stop` first.",
      );
    },
  );

  it.each([false, null])(
    "doesn't name it to someone who may not see the channel: %s",
    async (seen) => {
      sees = seen;
      expect(await tryStart()).toBe(
        "Libby is already recording another campaign in this server. She can record **Storm** once that recording has stopped.",
      );
    },
  );

  it("refuses for other reasons first, and names nothing", async () => {
    holders[STORM] = [];
    expect(await tryStart()).toBe(
      "Libby only lets the DM and players of **Storm** start recording.",
    );
  });

  it.each(["the same campaign", "a database that is down"])(
    "says only that there is one for %s",
    async (why) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      if (why !== "the same campaign") db.getCampaignsForGuild.mockRejectedValue(new Error("down"));
      expect(await tryStart(why === "the same campaign" ? "campaign-1" : STORM)).toBe(
        "A recording has already started in this server. To record something else, use `/stop` first.",
      );
    },
  );
});

const lastReply = (interaction: ReturnType<typeof fakeInteraction>) => {
  const reply = interaction.editReply.mock.lastCall![0];
  return (reply as { content?: string }).content ?? reply;
};

describe("/start while Libby waits for a session's people", () => {
  const ALREADY =
    "A recording has already started in this server. To record something else, use `/stop` first.";
  const waiting = {
    sessionId: "s1",
    campaignId: "campaign-1",
    inVoice: true,
    voiceChannelId: () => "voice-1",
    isWaiting: vi.fn(() => true),
    carryOn: vi.fn(async () => ({ outcome: "unseen" })),
    makeWay: vi.fn(async (_check: () => void) => true),
    control: { record: vi.fn(), refresh: vi.fn(async () => {}) },
  };

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    waiting.isWaiting.mockReturnValue(true);
    waiting.makeWay.mockResolvedValue(true);
    waiting.control.refresh.mockResolvedValue(undefined);
    waiting.control.record.mockReturnValue({
      campaignName: "Tale",
      control: "members",
      dmId: null,
      memberIds: new Set(["user-1"]),
      adminIds: new Set(),
    });
    setActiveSession("guild-1", waiting as never);
  });
  afterEach(() => {
    vi.useRealTimers();
    failedStart.noteFailedStart.mockReset();
    setActiveSession("guild-1", null);
  });

  const run = (interaction: ReturnType<typeof fakeInteraction>) =>
    start.handler(interaction as unknown as StartInteraction);

  it("goes on without the database only for someone the last list allows", async () => {
    vi.useFakeTimers();
    const away = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    waiting.control.refresh.mockRejectedValue(away);
    db.getCampaignsForGuild.mockRejectedValue(away);
    const allowed = fakeInteraction();
    await run(allowed);
    expect(waiting.carryOn).toHaveBeenCalledOnce();

    waiting.carryOn.mockClear();
    const stranger = fakeInteraction();
    stranger.user.id = "stranger";
    stranger.guild.voiceStates.cache.set("stranger", { channelId: "voice-1" });
    const refused = run(stranger);
    await vi.advanceTimersByTimeAsync(START_WAIT_MS);
    await refused;
    expect(waiting.carryOn).not.toHaveBeenCalled();
    expect(stranger.followUp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: ENDED_REPLIES.away }),
    );
  });

  it("looks again whether she still waits once it is known who may", async () => {
    waiting.control.refresh.mockImplementation(
      async () => void waiting.isWaiting.mockReturnValue(false),
    );
    const interaction = fakeInteraction();
    await run(interaction);
    expect(waiting.carryOn).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toBe(ALREADY);
  });

  it("never ends a session of the same campaign for a new one", async () => {
    // Another /start began it, and everyone left again, before this one's turn.
    setActiveSession("guild-1", null);
    failedStart.noteFailedStart.mockImplementation(() =>
      setActiveSession("guild-1", waiting as never),
    );
    const interaction = fakeInteraction();
    await run(interaction);
    expect(waiting.makeWay).not.toHaveBeenCalled();
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toBe(ALREADY);
  });

  // Nobody gains anything if she then can't record the new one either.
  it.each([
    ["she may not join their channel", { permissionsFor: () => new PermissionsBitField([]) }],
    [
      "their channel is full",
      { full: true, permissionsFor: () => new PermissionsBitField(["ViewChannel", "Connect"]) },
    ],
  ])("doesn't end the waiting session for another campaign when %s", async (_why, state) => {
    db.getCampaignsForGuild.mockResolvedValue([{ id: "campaign-2", name: "Storm" }]);
    const interaction = fakeInteraction();
    interaction.options.getString = () => "campaign-2";
    Object.assign(interaction.client, { user: { id: "libby" } });
    Object.assign(interaction.guild, { available: true, shard: { status: Status.Ready } });
    Object.assign(interaction.guild.channels.cache.get("voice-1")!, state);
    await run(interaction);
    expect(waiting.makeWay).not.toHaveBeenCalled();
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toBe("full" in state ? FULL_REPLY : NOT_ALLOWED_REPLY);

    // For the campaign she waits for, that session says it, with where she is.
    db.getCampaignsForGuild.mockResolvedValue([{ id: "campaign-1", name: "Tale" }]);
    for (const asked of ["campaign-1", null]) {
      waiting.carryOn.mockClear();
      waiting.carryOn.mockResolvedValueOnce({ outcome: "refused" });
      interaction.options.getString = () => asked as never;
      await run(interaction);
      expect(waiting.carryOn).toHaveBeenCalledOnce();
      expect(lastReply(interaction)).toContain("she's still waiting for");
    }
  });

  it("needs a folder only for a new recording, and never ends the waiting session without one", async () => {
    for (let i = 0; i < 3; i++) {
      folders.pickRecordingsDir.mockRejectedValueOnce(new NoRecordingsDirError("none"));
    }
    const other = fakeInteraction();
    other.options.getString = () => "campaign-2";
    db.getCampaignsForGuild.mockResolvedValue([
      { id: "campaign-1", name: "Tale" },
      { id: "campaign-2", name: "Storm" },
    ]);
    await run(other);
    expect(waiting.makeWay).not.toHaveBeenCalled();
    expect(lastReply(other)).toBe(NO_FOLDER_REPLY);

    // A typed name is looked up in the database first.
    waiting.carryOn.mockClear();
    const same = fakeInteraction();
    same.options.getString = () => "Tale";
    await run(same);
    expect(waiting.carryOn).toHaveBeenCalledOnce();

    waiting.isWaiting.mockReturnValue(false);
    const late = fakeInteraction();
    late.options.getString = () => "Tale";
    await run(late);
    expect(lastReply(late)).toBe(ALREADY);
  });

  it("doesn't end the waiting session when the new one was stopped just before", async () => {
    db.getCampaignsForGuild.mockResolvedValue([{ id: "campaign-2", name: "Storm" }]);
    const ended = vi.fn();
    waiting.makeWay.mockImplementation(async (mayGoOn) => {
      endStarts("guild-1", "stopped");
      mayGoOn();
      ended();
      return true;
    });
    const interaction = fakeInteraction();
    interaction.options.getString = () => "campaign-2";
    await run(interaction);
    expect(waiting.makeWay).toHaveBeenCalledOnce();
    // The handler answers before the step that asked is over.
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toBe(ENDED_REPLIES.stopped);
  });
});

describe("/start in a voice channel Libby may not be able to join", () => {
  const { Connect, MoveMembers, ViewChannel } = PermissionFlagsBits;

  // Runs /start with these permissions, null when Libby's own member isn't cached.
  async function startWith(
    allowed: bigint[] | null,
    { full = false, inside = false, gateway = Status.Ready } = {},
  ) {
    const interaction = fakeInteraction();
    Object.assign(interaction.client, { user: { id: "libby" } });
    Object.assign(interaction.guild, { available: true, shard: { status: gateway } });
    const channel = interaction.guild.channels.cache.get("voice-1") as Record<string, unknown>;
    channel.permissionsFor = () => allowed && new PermissionsBitField(allowed);
    channel.full = full;
    if (inside) members(interaction).set("libby", { user: { bot: true } });
    await start.handler(interaction as unknown as StartInteraction);
    const [reply] = interaction.editReply.mock.calls[0]!;
    const { content = null } = reply as { content?: string };
    return { content, started: worker.startRecordingSession.mock.calls.length === 1 };
  }

  it.each([
    ["she may not connect", [ViewChannel], {}, NOT_ALLOWED_REPLY],
    ["she may not see it", [Connect], {}, NOT_ALLOWED_REPLY],
    ["it is full", [ViewChannel, Connect], { full: true }, FULL_REPLY],
  ])(
    "says privately what to do, and opens no session, when %s",
    async (_why, allowed, o, reply) => {
      expect(await startWith(allowed, o)).toEqual({ content: reply, started: false });
    },
  );

  // It must never refuse what would have worked.
  it.each([
    ["she may join", [ViewChannel, Connect], {}],
    ["it is full, but she may move members", [ViewChannel, Connect, MoveMembers], { full: true }],
    ["it is full, but she is in it", [ViewChannel, Connect], { full: true, inside: true }],
    ["she can't tell", null, { full: true }],
    ["what she knows may be old", [], { full: true, gateway: Status.Reconnecting }],
  ])("starts when %s", async (_why, allowed, options) => {
    expect((await startWith(allowed, options)).started).toBe(true);
  });
});

const privateReply = (content: string) => ({ content, flags: MessageFlags.Ephemeral });
const refuse = async () => Promise.reject(new Error("Unknown interaction"));

describe("/start before Libby is in voice", () => {
  let settleJoined: (never: StartEnd | null) => void;
  const live = {
    sessionId: "",
    inVoice: false,
    startedAt: new Date(),
    joined: null as unknown as Promise<StartEnd | null>,
    isWaiting: () => false,
    control: { record: () => null },
    post: vi.fn(async (_: string): Promise<(() => Promise<unknown>) | undefined> => undefined),
    recordedMs: () => 0,
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    live.inVoice = false;
    live.joined = new Promise((resolve) => (settleJoined = resolve));
    live.post.mockReset().mockResolvedValue(undefined);
    session.attachRecordingSession.mockImplementation((...args: unknown[]) => {
      live.sessionId = args[4] as string;
      setActiveSession("guild-1", live as never);
    });
  });
  afterEach(() => {
    setActiveSession("guild-1", null);
    vi.useRealTimers();
  });

  async function run(interaction = fakeInteraction()) {
    const running = start.handler(interaction as unknown as StartInteraction);
    await vi.advanceTimersByTimeAsync(0);
    return { interaction, running };
  }
  function joins() {
    live.inVoice = true;
    live.startedAt = new Date();
    settleJoined(null);
  }
  const aNotice = expect.objectContaining({ embeds: expect.any(Array) });

  it("says that she records only once she is there, with the time from then on", async () => {
    const { interaction, running } = await run();
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_MS - 1);
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
    joins();
    await running;
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(aNotice);
    const time = Math.floor(live.startedAt.getTime() / 1000);
    expect(JSON.stringify(interaction.followUp.mock.calls)).toContain(`<t:${time}:t>`);
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_PUBLIC_MS);
    expect(live.post).not.toHaveBeenCalled();
  });

  it("tells the person after a while, then the table, then that she records", async () => {
    const { interaction, running } = await run();
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_MS);
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(JOINING_REPLY);
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_PUBLIC_MS - SLOW_JOIN_MS);
    expect(live.post).toHaveBeenCalledExactlyOnceWith(stillJoiningMessage("The Sunken Library"));
    expect(stillJoiningMessage("The *Sunken* Library")).toContain("**The \\*Sunken\\* Library**");
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_PUBLIC_MS);
    expect(live.post).toHaveBeenCalledOnce();
    joins();
    await running;
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(aNotice);
  });

  it.each<StartEnd>(["empty", "stopped", "removed", "gone", "unjoinable", "denied", "closed"])(
    "says that nothing was recorded, and posts no notice, when it ends as %s",
    async (reason) => {
      const { interaction, running } = await run();
      settleJoined(reason);
      await running;
      expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(ENDED_REPLIES[reason]);
      expect(interaction.followUp).not.toHaveBeenCalled();
      expect(live.post).not.toHaveBeenCalled();
    },
  );

  it("says it in a new message to whoever was told that she keeps trying", async () => {
    const { interaction, running } = await run();
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_MS);
    settleJoined("empty");
    await running;
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(privateReply(ENDED_REPLIES.empty));
    expect(interaction.deleteReply).toHaveBeenCalledOnce();
    expect(live.post).not.toHaveBeenCalled();
  });

  it("tells the table too once it was told that she keeps trying", async () => {
    const { running } = await run();
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_PUBLIC_MS);
    settleJoined("denied");
    await running;
    expect(live.post).toHaveBeenLastCalledWith(ENDED_REPLIES.denied);
  });

  it.each<[string, StartEnd | null]>([
    ["she records", null],
    ["it is over", "denied"],
  ])("takes back that she keeps trying when Discord posts it once %s", async (_what, never) => {
    const { running } = await run();
    const slow = Promise.withResolvers<() => Promise<unknown>>();
    live.post.mockReturnValueOnce(slow.promise);
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_PUBLIC_MS);
    if (never) settleJoined(never);
    else joins();
    await running;
    const takeBack = vi.fn(async (): Promise<unknown> => undefined);
    takeBack.mockRejectedValueOnce(new Error("Service Unavailable"));
    slow.resolve(takeBack);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(takeBack).toHaveBeenCalledTimes(2);
  });

  it("leaves that message when it came in time, and doesn't try it again once she records", async () => {
    const takeBack = vi.fn(async () => undefined);
    const first = await run();
    live.post.mockResolvedValueOnce(takeBack);
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_PUBLIC_MS);
    joins();
    await first.running;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(takeBack).not.toHaveBeenCalled();

    setActiveSession("guild-1", null);
    live.inVoice = false;
    live.joined = new Promise((resolve) => (settleJoined = resolve));
    live.post.mockReset().mockRejectedValue(new Error("Service Unavailable"));
    const second = await run();
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_PUBLIC_MS);
    expect(live.post).toHaveBeenCalledOnce();
    joins();
    await second.running;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(live.post).toHaveBeenCalledOnce();
  });

  it("says that she records only after Discord took that she is still trying", async () => {
    const { interaction, running } = await run();
    const slow = Promise.withResolvers<void>();
    interaction.editReply.mockReturnValueOnce(slow.promise);
    await vi.advanceTimersByTimeAsync(SLOW_JOIN_MS);
    joins();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(interaction.followUp).not.toHaveBeenCalled();
    slow.resolve();
    await running;
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(aNotice);
  });

  it("starts though Discord takes no answer, and posts why when it didn't work", async () => {
    const interaction = fakeInteraction();
    interaction.deferReply.mockImplementation(refuse);
    interaction.editReply.mockImplementation(refuse);
    interaction.followUp.mockImplementation(refuse);
    const { running } = await run(interaction);
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    settleJoined("denied");
    await running;
    expect(live.post).toHaveBeenCalledExactlyOnceWith(ENDED_REPLIES.denied);
  });

  it.each([
    ["the same campaign", "campaign-1"],
    ["another campaign", "campaign-2"],
    ["a campaign that isn't there", "Strom"],
  ])("never says that she records to a /start that comes in between, for %s", async (_, asked) => {
    const interaction = fakeInteraction();
    interaction.options.getString = () => asked;
    db.getCampaignsForGuild.mockImplementation(async () => {
      setActiveSession("guild-1", {
        ...live,
        campaignId: "campaign-1",
        voiceChannelId: () => "voice-1",
        control: {
          record: () => ({ campaignName: "Tale", control: "members", memberIds: new Set() }),
        },
      } as never);
      return [
        { id: "campaign-1", name: "Tale" },
        { id: "campaign-2", name: "Storm" },
      ];
    });
    await (
      await run(interaction)
    ).running;
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("Libby is still trying to get into the voice channel");
  });

  it("tells another /start that she is still trying", async () => {
    const { running } = await run();
    const second = await run();
    await second.running;
    expect(second.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content:
        "Someone already used `/start`. Libby is still trying to get into the voice channel, so she isn't recording yet. She'll post a message once she is.",
      allowedMentions: { parse: [] },
    });
    joins();
    await running;
  });
});
