import { EventEmitter } from "node:events";
import { MessageFlags, type APIEmbed, type Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const recording = vi.hoisted(() => ({
  getActiveSession: vi.fn(),
  getUnfinishedShutdowns: vi.fn(),
  wasStartedHere: vi.fn(() => false),
}));
vi.mock("../recording.ts", () => recording);
const stopMark = vi.hoisted(() => ({
  noteStopAsked: vi.fn(),
  markEarlierSessionsStopped: vi.fn(),
}));
vi.mock("../stop-mark.ts", () => stopMark);
const db = vi.hoisted(() => ({
  getCampaignMeta: vi.fn(),
  getCampaignRoleHolders: vi.fn(),
  getRecordingNotice: vi.fn(),
  audioLimit: () => ({ days: null, problem: null }),
  getStoppedSessionWait: vi.fn(),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));
vi.mock("../env.ts", () => ({ WEB_URL: "https://libby.example" }));

const { checkRecordingControl } = await import("./recording-control.ts");
const { stopButton, ALREADY_STOPPED_REPLY } = await import("./stop-button.ts");
const { CHECKING_REPLY, STILL_SAVING_REPLY, unknownRecordingReply } = await import("./stop.ts");
const {
  beginRecovery,
  endRecovery,
  firstTryDone,
  keepTrying,
  noteClosed,
  noteClosing,
  stopWasAsked,
} = await import("../pending-recovery.ts");
const { recordingNotice, stopButtonId } = await import("../recording-notice.ts");

type Interaction = Parameters<typeof stopButton>[0];

const SESSION = "1766088000000";
const notice = recordingNotice({
  campaignId: "campaign-1",
  campaignName: "The Sunken Library",
  sessionId: SESSION,
  voiceChannelId: "voice-1",
  startedBy: "dm-1",
  startedAt: new Date("2026-12-18T20:00:00Z"),
  webUrl: "https://libby.example",
});

const toMessageComponents = (rows: unknown[]) =>
  (rows as { components: Record<string, unknown>[] }[]).map((row) => ({
    components: row.components.map((c) => ({
      customId: (c.custom_id as string | undefined) ?? null,
      url: (c.url as string | undefined) ?? null,
      disabled: (c.disabled as boolean | undefined) ?? false,
    })),
  }));

// The notice message as discord.js exposes it on a click: components carry
// camelCase customId/url/disabled.
function noticeMessage(payload: { embeds: APIEmbed[]; components: unknown[] } = notice) {
  const message = {
    embeds: payload.embeds.map((embed) => ({ toJSON: () => embed })),
    components: toMessageComponents(payload.components),
    edit: vi.fn(async (next: { embeds: APIEmbed[]; components: unknown[] }) => {
      message.embeds = next.embeds.map((embed) => ({ toJSON: () => embed }));
      message.components = toMessageComponents(next.components);
    }),
  };
  return message;
}

function click(userId: string, message = noticeMessage(), customId = stopButtonId(SESSION)) {
  return {
    customId,
    guildId: "guild-1",
    user: { id: userId },
    message,
    reply: vi.fn(async () => {}),
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async () => {}),
  };
}

let control: "members" | "dm" = "members";

function recoveringBot(): Client {
  const guilds = { cache: new Map([["guild-1", { id: "guild-1" }]]) };
  return Object.assign(new EventEmitter(), { guilds, user: null }) as unknown as Client;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T23:02:30Z"));
  control = "members";
  recording.getUnfinishedShutdowns.mockReturnValue([]);
  db.getCampaignMeta.mockImplementation(async () => ({
    guildId: "guild-1",
    name: "The Sunken Library",
    dmId: "dm-1",
    recordingControl: control,
  }));
  db.getCampaignRoleHolders.mockResolvedValue({
    memberIds: ["dm-1", "player-1"],
    adminIds: ["admin-1"],
  });
});

function activeSession(end = vi.fn(async () => {})) {
  const session = {
    sessionId: SESSION,
    campaignId: "campaign-1",
    // Who may stop, as last read before the database went down.
    control: {
      record: () => ({
        campaignName: "The Sunken Library",
        control: "dm",
        dmId: "dm-1",
        memberIds: new Set(["dm-1", "player-1"]),
        adminIds: new Set(["admin-1"]),
      }),
      check: (userId: string) => checkRecordingControl(userId, "campaign-1", "stop"),
      hold: () => () => {},
      ask: () => true,
      stop: () => {},
    },
    startedAt: new Date("2026-12-18T20:00:00Z"),
    lastedMs: () => (3 * 60 + 2) * 60_000,
    stopTold: () => false,
    end,
    leftVoice: Promise.resolve(),
  };
  recording.getActiveSession.mockReturnValue(session);
  return session;
}

describe("Stop recording button", () => {
  it("stops the recording for a player and confirms privately", async () => {
    const session = activeSession();
    const interaction = click("player-1");

    await stopButton(interaction as unknown as Interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(session.end).toHaveBeenCalledOnce();
    expect(interaction.editReply).toHaveBeenCalledWith("Stopped. The session lasted 3h 02m.");
  });

  it("notes the request before Discord has answered, as the process may end at any moment", async () => {
    const session = activeSession();
    const hold = vi.spyOn(session.control, "hold");
    const interaction = click("player-1");
    const deferred = Promise.withResolvers<void>();
    interaction.deferReply.mockReturnValue(deferred.promise);

    const stopping = stopButton(interaction as unknown as Interaction);
    await new Promise((resolve) => setImmediate(resolve));

    expect(interaction.deferReply).toHaveBeenCalledOnce();
    expect(hold).toHaveBeenCalledWith("player-1");
    expect(session.end).not.toHaveBeenCalled();

    deferred.resolve();
    await stopping;
    expect(session.end).toHaveBeenCalledOnce();
  });

  it("stops when Discord no longer takes an answer, as for a click during an outage", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const session = activeSession();
    const interaction = click("player-1");
    interaction.deferReply.mockRejectedValue(new Error("Unknown interaction"));

    await stopButton(interaction as unknown as Interaction);

    expect(session.end).toHaveBeenCalledOnce();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it.each([
    [
      "members",
      "outsider-1",
      "Libby only lets the DM and players of **The Sunken Library** stop recording.",
    ],
    ["dm", "player-1", "Libby only lets the DM of **The Sunken Library** stop recording."],
  ] as const)("with %s, refuses %s privately and keeps recording", async (setting, user, reply) => {
    control = setting;
    const session = activeSession();
    const interaction = click(user);

    await stopButton(interaction as unknown as Interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(reply);
    expect(session.end).not.toHaveBeenCalled();
    expect(interaction.message.edit).not.toHaveBeenCalled();
  });

  it.each(["dm-1", "admin-1"])("with dm, lets %s stop", async (user) => {
    control = "dm";
    const session = activeSession();

    await stopButton(click(user) as unknown as Interaction);

    expect(session.end).toHaveBeenCalledOnce();
  });

  it("goes by who could stop before the database went down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.getCampaignRoleHolders.mockRejectedValue(new Error("connect ECONNREFUSED"));
    const session = activeSession();

    const refused = click("player-1");
    await stopButton(refused as unknown as Interaction);
    expect(session.end).not.toHaveBeenCalled();
    expect(refused.editReply).toHaveBeenCalledExactlyOnceWith(
      "Libby can't check right now whether you're allowed to stop this recording. She'll remember that you asked, and stop once she can check that you are. The DM of **The Sunken Library** can still stop it right away. Disconnecting Libby from the voice channel also ends the recording.",
    );

    await stopButton(click("dm-1") as unknown as Interaction);
    expect(session.end).toHaveBeenCalledOnce();
  });

  it("closes an old notice with the words for a session that waits", async () => {
    recording.getActiveSession.mockReturnValue(null);
    db.getStoppedSessionWait.mockResolvedValueOnce({
      campaignId: "campaign-1",
      waits: true,
      transcribed: false,
    });
    const interaction = click("player-1");
    await stopButton(interaction as unknown as Interaction);
    const edited = JSON.stringify(interaction.message.edit.mock.calls);
    expect(edited).toContain("once this campaign has an active subscription");
    expect(edited).toContain('"label":"Session page"');
  });

  it("answers a click after the recording stopped privately", async () => {
    recording.getActiveSession.mockReturnValue(null);
    const interaction = click("player-1");

    await stopButton(interaction as unknown as Interaction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: ALREADY_STOPPED_REPLY,
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.deferReply).not.toHaveBeenCalled();
  });

  it("won't stop a newer recording from an old notice", async () => {
    const session = activeSession();
    const interaction = click("dm-1", noticeMessage(), stopButtonId("1700000000000"));

    await stopButton(interaction as unknown as Interaction);

    expect(session.end).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: ALREADY_STOPPED_REPLY,
      flags: MessageFlags.Ephemeral,
    });
  });

  it("disables a stale notice's button when clicked", async () => {
    recording.getActiveSession.mockReturnValue(null);
    const interaction = click("player-1");

    await stopButton(interaction as unknown as Interaction);

    const edited = interaction.message.edit.mock.calls[0]![0];
    expect(edited.embeds[0]).toMatchObject({ title: "Recording stopped" });
    expect((edited.components as { components: unknown[] }[])[0]!.components[0]).toMatchObject({
      label: "Recording stopped",
      disabled: true,
    });

    // A further click finds the button disabled and changes nothing.
    const again = click("player-1", interaction.message);
    await stopButton(again as unknown as Interaction);
    expect(again.reply).toHaveBeenCalledWith({
      content: ALREADY_STOPPED_REPLY,
      flags: MessageFlags.Ephemeral,
    });
    expect(again.message.edit).toHaveBeenCalledTimes(1);
  });

  it("is remembered while recovery may still resume the recording, leaving the notice live", async () => {
    recording.getActiveSession.mockReturnValue(null);
    beginRecovery(recoveringBot());
    const attempt = vi.fn(async () => false);
    void keepTrying("guild-1", [600_000], attempt);
    firstTryDone("guild-1");
    try {
      const interaction = click("player-1");
      await stopButton(interaction as unknown as Interaction);

      // At once, rather than in ten minutes.
      expect(attempt).toHaveBeenCalledOnce();
      expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^Libby isn't recording right now\. She can't check yet/),
      );
      expect(interaction.message.edit).not.toHaveBeenCalled();
      await expect(stopWasAsked("guild-1", SESSION, async () => true)).resolves.toBe(true);
      await expect(stopWasAsked("guild-1", "newer", async () => true)).resolves.toBe(false);
      expect(stopMark.noteStopAsked).toHaveBeenCalledExactlyOnceWith(
        "guild-1",
        "player-1",
        SESSION,
      );
    } finally {
      endRecovery("guild-1");
    }
  });

  it("says it has stopped once recovery closed it, without waiting for the next try", async () => {
    recording.getActiveSession.mockReturnValue(null);
    beginRecovery(recoveringBot());
    void keepTrying("guild-1", [600_000], async () => true);
    firstTryDone("guild-1");
    const interaction = click("player-1");
    try {
      await stopButton(interaction as unknown as Interaction);
    } finally {
      endRecovery("guild-1");
    }
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(ALREADY_STOPPED_REPLY);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("says after a few seconds that she is checking, and then what she found", async () => {
    vi.useFakeTimers();
    recording.getActiveSession.mockReturnValue(null);
    stopMark.noteStopAsked.mockReturnValueOnce(true);
    beginRecovery(recoveringBot());
    const attempt = Promise.withResolvers<boolean>();
    void keepTrying("guild-1", [600_000], () => attempt.promise);
    firstTryDone("guild-1");
    const interaction = click("player-1");
    try {
      const handled = stopButton(interaction as unknown as Interaction);
      await vi.advanceTimersByTimeAsync(3_000);
      attempt.resolve(false);
      await handled;
    } finally {
      endRecovery("guild-1");
      vi.useFakeTimers({ toFake: ["Date"] });
    }
    expect(interaction.editReply.mock.calls).toEqual([
      [CHECKING_REPLY],
      [unknownRecordingReply(true)],
    ]);
  });

  it.each([
    ["while she is still ending it", true, STILL_SAVING_REPLY],
    ["once she has ended it", false, ALREADY_STOPPED_REPLY],
  ])("says that it has stopped after half a minute %s", async (_when, busy, reply) => {
    vi.useFakeTimers();
    recording.getActiveSession.mockReturnValue(null);
    beginRecovery(recoveringBot());
    if (busy) noteClosing("guild-1", SESSION);
    else noteClosed("guild-1", { sessionId: SESSION, outcome: "recap" });
    const interaction = click("player-1");
    try {
      const handled = stopButton(interaction as unknown as Interaction);
      await vi.advanceTimersByTimeAsync(30_000);
      await handled;
    } finally {
      endRecovery("guild-1");
      vi.useFakeTimers({ toFake: ["Date"] });
    }
    expect(interaction.editReply.mock.calls).toEqual([[CHECKING_REPLY], [reply]]);
  });

  it("doesn't say so of a recording because she is ending another one", async () => {
    vi.useFakeTimers();
    recording.getActiveSession.mockReturnValue(null);
    beginRecovery(recoveringBot());
    noteClosing("guild-1", "an-older-one");
    const interaction = click("player-1");
    try {
      const handled = stopButton(interaction as unknown as Interaction);
      await vi.advanceTimersByTimeAsync(30_000);
      await handled;
    } finally {
      endRecovery("guild-1");
      vi.useFakeTimers({ toFake: ["Date"] });
    }
    expect(interaction.editReply).toHaveBeenLastCalledWith(unknownRecordingReply(false));
  });

  it("answers at once for a recording begun since the restart, whatever recovery is at", async () => {
    recording.getActiveSession.mockReturnValue(null);
    recording.wasStartedHere.mockReturnValueOnce(true);
    beginRecovery(recoveringBot());
    noteClosing("guild-1", "an-older-one");
    const interaction = click("player-1");
    try {
      await stopButton(interaction as unknown as Interaction);
      // Nor is it a request to stop the older one.
      expect(await stopWasAsked("guild-1", "an-older-one", async () => true)).toBe(false);
    } finally {
      endRecovery("guild-1");
    }
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: ALREADY_STOPPED_REPLY }),
    );
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it("follows the usual rule when recovery resumes the recording", async () => {
    recording.getActiveSession.mockReturnValue(null);
    control = "dm";
    beginRecovery(recoveringBot());
    const end = vi.fn(async () => {});
    void keepTrying("guild-1", [600_000], async () => {
      activeSession(end);
      return true;
    });
    firstTryDone("guild-1");
    const interaction = click("player-1");
    try {
      await stopButton(interaction as unknown as Interaction);
    } finally {
      endRecovery("guild-1");
      control = "members";
    }
    expect(interaction.deferReply).toHaveBeenCalledOnce();
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(
      "Libby found the earlier recording still open and hasn't ended it. Libby only lets the DM of **The Sunken Library** stop recording.",
    );
    expect(end).not.toHaveBeenCalled();
  });

  it("doesn't leave the notice to a /start that failed since", async () => {
    recording.getActiveSession.mockReturnValue(null);
    recording.getUnfinishedShutdowns.mockReturnValue([
      Object.assign(vi.fn(), { unsure: true, failedStart: true }),
    ]);
    const interaction = click("player-1");

    await stopButton(interaction as unknown as Interaction);

    expect(interaction.message.edit).toHaveBeenCalledOnce();
  });

  it("stops a recording recovery resumes, though Discord takes no answer any more", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    recording.getActiveSession.mockReturnValue(null);
    beginRecovery(recoveringBot());
    const end = vi.fn(async () => {});
    void keepTrying("guild-1", [600_000], async () => {
      activeSession(end);
      return true;
    });
    firstTryDone("guild-1");
    const interaction = click("player-1");
    interaction.deferReply.mockRejectedValue(new Error("Unknown interaction"));
    try {
      await stopButton(interaction as unknown as Interaction);
    } finally {
      endRecovery("guild-1");
    }
    expect(end).toHaveBeenCalledOnce();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it("doesn't leave the notice to the shutdown of another recording", async () => {
    recording.getActiveSession.mockReturnValue({ sessionId: "3" });
    recording.getUnfinishedShutdowns.mockReturnValue([Object.assign(vi.fn(), { sessionId: "2" })]);
    const interaction = click("player-1");

    await stopButton(interaction as unknown as Interaction);

    expect(interaction.message.edit).toHaveBeenCalledOnce();
  });

  it.each([
    ["its own", SESSION],
    ["one that may be about any session", undefined],
  ])("leaves the notice to a shutdown still in progress: %s", async (_case, sessionId) => {
    recording.getActiveSession.mockReturnValue(null);
    recording.getUnfinishedShutdowns.mockReturnValue([Object.assign(vi.fn(), { sessionId })]);
    const interaction = click("player-1");

    await stopButton(interaction as unknown as Interaction);

    expect(interaction.message.edit).not.toHaveBeenCalled();
  });

  it("confirms before the audio is saved", async () => {
    let finish!: () => void;
    activeSession(vi.fn(() => new Promise<void>((resolve) => (finish = resolve))));
    const interaction = click("player-1");

    const handled = stopButton(interaction as unknown as Interaction);
    await vi.waitFor(() =>
      expect(interaction.editReply).toHaveBeenCalledWith("Stopped. The session lasted 3h 02m."),
    );

    finish();
    await handled;
    expect(interaction.editReply).toHaveBeenCalledOnce();
  });

  it("says privately when the recording stopped but couldn't be saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    activeSession(
      vi.fn(async () => {
        throw new Error("database down");
      }),
    );
    const interaction = click("dm-1");

    await stopButton(interaction as unknown as Interaction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringMatching(/^Libby stopped recording but couldn't save the session/),
    );
  });
});
