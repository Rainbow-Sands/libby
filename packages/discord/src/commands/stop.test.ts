import { EventEmitter } from "node:events";
import { DiscordAPIError, MessageFlags, RESTJSONErrorCodes, type Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StopOutcome } from "../stop-outcome.ts";

const recording = vi.hoisted(() => ({
  getActiveSession: vi.fn(),
  getUnfinishedShutdown: vi.fn(),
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
  audioLimit: () => ({ days: null, problem: null }),
  getStoppedSessionWait: vi.fn(),
  settleFailureNotice: vi.fn(async () => {}),
  settleNoSpeechNotice: vi.fn(async () => {}),
  noteUnsavedAudioTold: vi.fn(async () => {}),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));

const { checkRecordingControl } = await import("./recording-control.ts");
const { announced, CHECKING_REPLY, ENDED_START_REPLY, stop, unknownRecordingReply } =
  await import("./stop.ts");
const {
  beginRecovery,
  endRecovery,
  firstTryDone,
  keepTrying,
  noteClosed,
  noteClosing,
  stopWasAsked,
} = await import("../pending-recovery.ts");

const { StartAttempt } = await import("../start-attempt.ts");

type StopInteraction = Parameters<typeof stop.handler>[0];

function fakeInteraction(guildId: string | null = "guild-1") {
  return {
    guildId,
    commandName: "stop",
    user: { id: "player-1" },
    reply: vi.fn(async () => {}),
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async () => {}),
    followUp: vi.fn(async () => ({ id: "public-1" })),
    deleteReply: vi.fn(async () => {}),
    channelId: "text-1",
    client: { channels: { fetch: vi.fn(async () => channel) } },
  };
}

// What they posted for everyone.
const publicly = (...all: ReturnType<typeof fakeInteraction>[]) =>
  all.flatMap(({ followUp }) => followUp.mock.calls as unknown[][]);

// A shutdown that goes on after Libby left voice.
const shutdownOf = (work: () => Promise<StopOutcome>) =>
  Object.assign(async () => ({ outcome: await work(), sessionId: "1766088000000" }), {
    sessionId: "1766088000000",
  });

function recoveringBot(): Client {
  const guilds = { cache: new Map([["guild-1", { id: "guild-1" }]]) };
  return Object.assign(new EventEmitter(), { guilds, user: null }) as unknown as Client;
}

// Where someone waits for a /start.
const voiceChannel = {
  id: "voice-1",
  guild: { id: "guild-1", channels: { cache: new Map([["voice-1", {}]]) } },
  members: new Map([["player-1", { user: { bot: false } }]]),
};

// The channel as an ordinary bot sees it, without the interaction.
const channel = { isTextBased: () => true, messages: { edit: vi.fn(async () => {}) } };

function activeSession(
  end: () => Promise<StopOutcome>,
  leftVoice = Promise.resolve(),
  closed: Promise<StopOutcome> = new Promise(() => {}),
  settled: Promise<StopOutcome | null> = Promise.resolve(null),
) {
  recording.getActiveSession.mockReturnValue({
    sessionId: "1766088000000",
    campaignId: "campaign-1",
    control: CONTROL,
    segmentCount: 412,
    startedAt: new Date("2026-12-18T20:00:00Z"),
    lastedMs: () => (3 * 60 + 2) * 60_000,
    stopTold: () => false,
    end,
    leftVoice,
    closed,
    settled,
    inVoice: true,
  });
}

// Who may stop, as last read before the database went down.
const KNOWN = {
  campaignName: "The Sunken Library",
  control: "members",
  dmId: "dm-1",
  memberIds: new Set(["dm-1", "player-1"]),
  adminIds: new Set(),
};
const CONTROL = {
  record: () => KNOWN,
  check: (userId: string) => checkRecordingControl(userId, "campaign-1", "stop"),
  hold: () => () => {},
  ask: () => true,
  stop: () => {},
};
const SAVING = "Recording stopped. The session lasted 3h 02m. Libby is saving the audio.";
const STOPPED = "Recording stopped. The session lasted 3h 02m.";
const PAGE = "https://libby.example/campaigns/campaign-1/sessions/1766088000000";
const FOLLOW = `${STOPPED} You can follow it here: <${PAGE}>`;
const LINKED = `${STOPPED} Libby posts what happens next here: https://discord.com/channels/guild-1/text-1/public-1`;
const RECAP_COMES = `${STOPPED} The recap will be posted here when it's ready.`;
const UNFINISHED =
  "Libby stopped recording but couldn't save the session yet. She'll keep trying, or you can run `/stop` again to retry now.";

beforeEach(() => {
  vi.clearAllMocks();
  announced.clear();
  recording.getUnfinishedShutdown.mockReturnValue(null);
  db.getCampaignMeta.mockResolvedValue({
    guildId: "guild-1",
    name: "The Sunken Library",
    dmId: "dm-1",
    recordingControl: "members",
  });
  db.getCampaignRoleHolders.mockResolvedValue({ memberIds: ["player-1"], adminIds: [] });
  db.getStoppedSessionWait.mockResolvedValue({
    campaignId: "campaign-1",
    waits: false,
    transcribed: false,
  });
  vi.stubEnv("WEB_URL", "https://libby.example/");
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

  it("ends a /start that isn't in voice yet, without saying that a recording stopped", async () => {
    const end = vi.fn(async () => "unknown" as const);
    activeSession(end);
    recording.getActiveSession.mockReturnValue({
      ...recording.getActiveSession(),
      inVoice: false,
    });
    const interaction = fakeInteraction();
    await stop.handler(interaction as unknown as StopInteraction);
    expect(end).toHaveBeenCalledOnce();
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(ENDED_START_REPLY);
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

  it("tells only the person asking when everyone is told already", async () => {
    activeSession(vi.fn(async () => "recap" as const));
    const session = recording.getActiveSession();
    recording.getActiveSession.mockReturnValue({ ...session, stopTold: () => true });
    const interaction = fakeInteraction();
    await stop.handler(interaction as unknown as StopInteraction);
    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(interaction.deleteReply).not.toHaveBeenCalled();
    expect(interaction.editReply.mock.calls).toEqual([
      [FOLLOW],
      [
        "Recording stopped. The session lasted 3h 02m. The recap will be posted here when it's ready.",
      ],
    ]);
  });

  describe("used by several people", () => {
    const run = (one: ReturnType<typeof fakeInteraction>) =>
      stop.handler(one as unknown as StopInteraction);

    it("tells everyone once, and the others where that is", async () => {
      const end = Promise.withResolvers<StopOutcome>();
      activeSession(() => end.promise);
      const [first, ...others] = [fakeInteraction(), fakeInteraction(), fakeInteraction()];
      const post = Promise.withResolvers<{ id: string }>();
      first!.followUp.mockReturnValue(post.promise);
      const handled = [first!, ...others].map(run);
      await vi.waitFor(() => {
        for (const other of others) expect(other.editReply.mock.calls).toEqual([[FOLLOW]]);
      });
      post.resolve({ id: "public-1" });
      await vi.waitFor(() => {
        for (const other of others) expect(other.editReply).toHaveBeenLastCalledWith(LINKED);
      });
      end.resolve("recap");
      await Promise.all(handled);
      expect(publicly(first!, ...others)).toEqual([[{ content: SAVING }]]);
      expect(first!.editReply).toHaveBeenLastCalledWith({
        message: "public-1",
        content: RECAP_COMES,
      });
      // Nothing that would have to be edited later.
      for (const other of others) {
        expect(other.editReply.mock.calls).toEqual([[FOLLOW], [LINKED]]);
        expect(other.deleteReply).not.toHaveBeenCalled();
      }
    });

    it.each([
      ["at once", 0, false],
      ["after 2 seconds", 2_000, false],
      ["and takes no edits either", 0, true],
    ])("lets the next one tell everyone when Discord refuses the first %s", async (_, ms, dead) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const end = Promise.withResolvers<StopOutcome>();
      activeSession(() => end.promise);
      const [first, second, third] = [fakeInteraction(), fakeInteraction(), fakeInteraction()];
      const refuse = async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        throw new Error("Unknown Webhook");
      };
      first.followUp.mockImplementation(refuse);
      if (dead) first.editReply.mockRejectedValue(new Error("Unknown Webhook"));
      const handled = [first, second, third].map(run);
      await vi.advanceTimersByTimeAsync(ms);
      end.resolve("recap");
      await Promise.all(handled);
      expect(publicly(second, third)).toEqual([[{ content: SAVING }]]);
      expect(second.editReply).toHaveBeenLastCalledWith({
        message: "public-1",
        content: RECAP_COMES,
      });
      expect(third.editReply).toHaveBeenLastCalledWith(LINKED);
    });

    it("lets each of them try when one takes no edits and Discord refuses the others", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      activeSession(async () => {
        throw new Error("boom");
      });
      const all = [fakeInteraction(), fakeInteraction(), fakeInteraction()];
      for (const one of all) one.followUp.mockRejectedValue(new Error("Missing Access"));
      all[1]!.editReply.mockRejectedValue(new Error("Unknown Webhook"));
      await Promise.all(all.map(run));
      expect(publicly(all[0]!)).toContainEqual([{ content: SAVING }]);
      expect(publicly(all[2]!)).toContainEqual([{ content: SAVING }]);
      // Not that she couldn't save it, which won't stay true.
      expect(all[0]!.editReply).toHaveBeenLastCalledWith(FOLLOW);
      expect(all[2]!.editReply).toHaveBeenLastCalledWith(FOLLOW);
    });

    it("gives no link when it knows none", async () => {
      vi.stubEnv("WEB_URL", "");
      vi.spyOn(console, "error").mockImplementation(() => {});
      activeSession(() => new Promise(() => {}));
      const interaction = fakeInteraction();
      interaction.followUp.mockRejectedValue(new Error("Missing Access"));
      void run(interaction);
      await vi.waitFor(() => expect(interaction.followUp).toHaveBeenCalled());
      expect(interaction.editReply.mock.calls).toEqual([[STOPPED]]);
    });

    describe("one of them just after Libby left voice", () => {
      async function lateStop(
        first: ReturnType<typeof fakeInteraction>,
        work: () => Promise<StopOutcome>,
      ) {
        const late = fakeInteraction();
        activeSession(work);
        const handled = run(first);
        await vi.advanceTimersByTimeAsync(15);
        recording.getActiveSession.mockReturnValue(null);
        recording.getUnfinishedShutdown.mockReturnValue(shutdownOf(work));
        const handledLate = run(late);
        await vi.advanceTimersByTimeAsync(15);
        return { late, done: Promise.all([handled, handledLate]) };
      }

      it("is told where everyone is", async () => {
        const end = Promise.withResolvers<StopOutcome>();
        const first = fakeInteraction();
        const { late, done } = await lateStop(first, () => end.promise);
        expect(late.editReply.mock.calls).toEqual([[LINKED]]);
        end.resolve("recap");
        await done;
        expect(late.editReply.mock.calls).toEqual([[LINKED]]);
        expect(publicly(first, late)).toEqual([[{ content: SAVING }]]);
      });

      it("is told as well when it can't be saved yet", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const end = Promise.withResolvers<StopOutcome>();
        const { late, done } = await lateStop(fakeInteraction(), () => end.promise);
        end.reject(new Error("boom"));
        await done;
        expect(late.editReply.mock.calls).toEqual([[LINKED]]);
        expect(publicly(late)).toEqual([[{ content: UNFINISHED, flags: MessageFlags.Ephemeral }]]);
      });

      it("tells everyone when Discord refused the first one's message", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const end = Promise.withResolvers<StopOutcome>();
        const first = fakeInteraction();
        first.followUp.mockRejectedValue(new Error("Unknown Webhook"));
        const { late, done } = await lateStop(first, () => end.promise);
        end.resolve("recap");
        await done;
        expect(publicly(late)).toEqual([
          [
            {
              content:
                "Libby has saved the previous recording. The recap will be posted here when it's ready.",
            },
          ],
        ]);
      });

      it("keeps what was true when Discord refuses that message only then", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const [post, end] = [
          Promise.withResolvers<{ id: string }>(),
          Promise.withResolvers<StopOutcome>(),
        ];
        const first = fakeInteraction();
        first.followUp.mockReturnValue(post.promise);
        const { late, done } = await lateStop(first, () => end.promise);
        expect(late.editReply.mock.calls).toEqual([[FOLLOW]]);
        post.reject(new Error("Unknown Webhook"));
        await vi.advanceTimersByTimeAsync(15);
        expect(late.editReply.mock.calls).toEqual([[FOLLOW]]);
        end.reject(new Error("boom"));
        await done;
        expect(late.editReply.mock.calls).toEqual([[FOLLOW]]);
        expect(publicly(late)).toEqual([[{ content: UNFINISHED, flags: MessageFlags.Ephemeral }]]);
      });

      it.each([
        ["is gone", RESTJSONErrorCodes.UnknownMessage, 1],
        ["can't be edited for a while", 0, 0],
      ])("tells everyone anew only when that message is gone: it %s", async (_, code, messages) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const first = fakeInteraction();
        first.editReply.mockImplementation((async (reply: unknown) => {
          if (typeof reply === "object") throw new Error("Unknown Message");
        }) as never);
        channel.messages.edit.mockRejectedValueOnce(
          new DiscordAPIError({ code, message: "Unknown Message" }, code, 404, "PATCH", "", {}),
        );
        activeSession(async () => {
          throw new Error("boom");
        });
        await run(first);
        recording.getActiveSession.mockReturnValue(null);
        recording.getUnfinishedShutdown.mockReturnValue(shutdownOf(async () => "recap"));
        const late = fakeInteraction();
        await run(late);
        expect(publicly(late)).toHaveLength(messages);
      });

      it("isn't answered by the message about another session", async () => {
        activeSession(() => new Promise(() => {}));
        void run(fakeInteraction());
        await vi.advanceTimersByTimeAsync(15);
        recording.getActiveSession.mockReturnValue({
          ...recording.getActiveSession(),
          sessionId: "1766099000000",
        });
        const next = fakeInteraction();
        void run(next);
        await vi.advanceTimersByTimeAsync(15);
        expect(publicly(next)).toEqual([[{ content: SAVING }]]);
      });
    });
  });

  it("says at once that recording stopped, and edits in the rest once it is known", async () => {
    let finish!: (outcome: StopOutcome) => void;
    let leave!: () => void;
    const end = vi.fn(() => new Promise<StopOutcome>((resolve) => (finish = resolve)));
    activeSession(end, new Promise<void>((resolve) => (leave = resolve)));
    const interaction = fakeInteraction();

    const handled = stop.handler(interaction as unknown as StopInteraction);
    await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
    // Not before Libby has really left voice.
    expect(interaction.followUp).not.toHaveBeenCalled();
    leave();
    await vi.waitFor(() => expect(interaction.deleteReply).toHaveBeenCalledOnce());
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({ content: SAVING });

    finish("recap");
    await handled;
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      message: "public-1",
      content:
        "Recording stopped. The session lasted 3h 02m. The recap will be posted here when it's ready.",
    });
    expect(db.settleFailureNotice).not.toHaveBeenCalled();
  });

  it.each([
    [
      "recap-incomplete",
      " The recap will be posted here when it's ready, but it may miss parts. Libby hasn't been able to save some of the audio yet. She still has it and will keep trying.",
    ],
    [
      "unsaved",
      " Libby hasn't been able to save the audio yet. She still has it and will keep trying. The recap has to wait until it's saved.",
    ],
    ["failed", " Libby couldn't transcribe this session and is looking into it."],
    ["silent", " Libby didn't hear anyone speak, so there won't be a recap."],
    ["unknown", ""],
  ] as const)("says what became of the recording: %s", async (outcome, note) => {
    activeSession(async () => outcome);
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.editReply).toHaveBeenLastCalledWith({
      message: "public-1",
      content: `Recording stopped. The session lasted 3h 02m.${note}`,
    });
  });

  it.each([
    ["failed", "told"],
    ["unsaved", "waiting"],
  ] as const)(
    "takes back the worker's failure notice once it said so: %s",
    async (outcome, told) => {
      activeSession(async () => outcome);

      await stop.handler(fakeInteraction() as unknown as StopInteraction);

      expect(db.settleFailureNotice).toHaveBeenCalledExactlyOnceWith("1766088000000", told);
    },
  );

  it("takes back the notice that nobody spoke once it said so", async () => {
    activeSession(async () => "silent");
    await stop.handler(fakeInteraction() as unknown as StopInteraction);
    expect(db.settleNoSpeechNotice).toHaveBeenCalledExactlyOnceWith("1766088000000");
  });

  it("says it again once uploads that hung have ended", async () => {
    let settle!: (outcome: StopOutcome) => void;
    activeSession(
      async () => "unsaved",
      Promise.resolve(),
      Promise.resolve("unsaved"),
      new Promise((resolve) => (settle = resolve)),
    );
    const interaction = fakeInteraction();
    await stop.handler(interaction as unknown as StopInteraction);

    settle("failed");

    await vi.waitFor(() =>
      expect(db.settleFailureNotice).toHaveBeenLastCalledWith("1766088000000", "told"),
    );
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      message: "public-1",
      content:
        "Recording stopped. The session lasted 3h 02m. Libby couldn't transcribe this session and is looking into it.",
    });
  });

  it("edits the message itself once the interaction has expired", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    activeSession(async () => "failed");
    const interaction = fakeInteraction();
    interaction.editReply.mockImplementation((async (reply: unknown) => {
      if (typeof reply === "object") throw new Error("Invalid Webhook Token");
    }) as never);

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.client.channels.fetch).toHaveBeenCalledWith("text-1");
    expect(channel.messages.edit).toHaveBeenCalledExactlyOnceWith(
      "public-1",
      "Recording stopped. The session lasted 3h 02m. Libby couldn't transcribe this session and is looking into it.",
    );
    expect(db.settleFailureNotice).toHaveBeenCalledOnce();
  });

  it("leaves the worker's failure notice when no message could be edited", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    activeSession(async () => "failed");
    const interaction = fakeInteraction();
    interaction.editReply.mockImplementation((async (reply: unknown) => {
      if (typeof reply === "object") throw new Error("Invalid Webhook Token");
    }) as never);
    channel.messages.edit.mockRejectedValueOnce(new Error("Missing Access"));

    await stop.handler(interaction as unknown as StopInteraction);

    expect(db.settleFailureNotice).not.toHaveBeenCalled();
  });

  // Such as where Libby may not post, so that /start had no notice with a button.
  it("stops, gives the news privately and keeps the failure notice without a public message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const end = vi.fn(async () => "failed" as const);
    activeSession(end);
    const interaction = fakeInteraction();
    interaction.followUp.mockRejectedValue(new Error("Missing Access"));

    await stop.handler(interaction as unknown as StopInteraction);

    expect(end).toHaveBeenCalledOnce();
    expect(interaction.editReply).toHaveBeenLastCalledWith(
      "Recording stopped. The session lasted 3h 02m. Libby couldn't transcribe this session and is looking into it.",
    );
    expect(db.settleFailureNotice).not.toHaveBeenCalled();
  });

  it("stops the recording even when Discord refuses every reply", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const end = vi.fn(async () => "recap" as const);
    activeSession(end);
    const interaction = fakeInteraction();
    interaction.editReply.mockRejectedValue(new Error("Discord is down"));

    await stop.handler(interaction as unknown as StopInteraction);

    expect(end).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "waits for a subscription with audio unsaved",
      "recap-incomplete",
      () => {},
      "Libby hasn't been able to save some of the audio yet. She still has it and will keep trying. The recap may miss parts, and will be posted here once this campaign has an active subscription. See <https://libby.example/campaigns/campaign-1>.",
    ],
    [
      "waits for a subscription",
      "recap",
      () => {},
      "Libby will keep the recording and post the recap here once this campaign has an active subscription. See <https://libby.example/campaigns/campaign-1>.",
    ],
    [
      "can't read billing",
      "recap",
      () => db.getStoppedSessionWait.mockRejectedValue(new Error("db down")),
      "The recap will be posted here when it's ready.",
    ],
  ] as const)(
    "says what happens to the recap when it %s",
    async (_case, outcome, arrange, words) => {
      vi.stubEnv("WEB_URL", "https://libby.example/");
      vi.spyOn(console, "error").mockImplementation(() => {});
      db.getStoppedSessionWait.mockResolvedValue({
        campaignId: "campaign-1",
        waits: true,
        transcribed: false,
      });
      arrange();
      activeSession(async () => outcome);
      const interaction = fakeInteraction();
      await stop.handler(interaction as unknown as StopInteraction);
      vi.unstubAllEnvs();
      expect(interaction.editReply).toHaveBeenLastCalledWith({
        message: "public-1",
        content: `Recording stopped. The session lasted 3h 02m. ${words}`,
      });
      expect(db.getStoppedSessionWait).toHaveBeenCalledWith("1766088000000");
    },
  );

  it.each([
    ["refuses connections", () => Promise.reject(new Error("connect ECONNREFUSED"))],
    ["hangs", () => new Promise<never>(() => {})],
  ])("stops within seconds while the database %s", async (_how, answer) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.getCampaignMeta.mockImplementation(answer);
    db.getCampaignRoleHolders.mockImplementation(answer);
    const end = vi.fn(async () => {
      throw new Error("could not be closed");
    });
    activeSession(end);
    const interaction = fakeInteraction();

    const handled = stop.handler(interaction as unknown as StopInteraction);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(end).toHaveBeenCalledOnce();
    await handled;
    expect(interaction.followUp).toHaveBeenNthCalledWith(1, { content: SAVING });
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
      control: CONTROL,
      startedAt: new Date("2026-12-18T20:00:00Z"),
      lastedMs: () => (3 * 60 + 2) * 60_000,
      stopTold: () => false,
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
      control: CONTROL,
      startedAt: new Date("2026-12-18T20:00:00Z"),
      lastedMs: () => (3 * 60 + 2) * 60_000,
      stopTold: () => false,
      end,
    });
    const interaction = fakeInteraction();
    interaction.deferReply.mockRejectedValue(new Error("Unknown interaction"));

    await stop.handler(interaction as unknown as StopInteraction);

    expect(end).toHaveBeenCalledOnce();
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("says a failed stop publicly, how to retry privately, and the rest once it is closed", async () => {
    let close!: (outcome: StopOutcome) => void;
    activeSession(
      async () => {
        throw new Error("boom");
      },
      Promise.resolve(),
      new Promise((resolve) => (close = resolve)),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.editReply).toHaveBeenLastCalledWith({
      message: "public-1",
      content:
        "Recording stopped. The session lasted 3h 02m. Libby couldn't save the session yet and is looking into it.",
    });
    expect(interaction.followUp).toHaveBeenLastCalledWith({
      content: UNFINISHED,
      flags: MessageFlags.Ephemeral,
    });

    close("recap");
    await vi.waitFor(() =>
      expect(interaction.editReply).toHaveBeenLastCalledWith({
        message: "public-1",
        content:
          "Recording stopped. The session lasted 3h 02m. The recap will be posted here when it's ready.",
      }),
    );
  });

  it("says how to retry when the one it ended couldn't be saved, also one begun since a restart", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    recording.wasStartedHere.mockReturnValue(true);
    activeSession(async () => {
      throw new Error("boom");
    });
    const interaction = fakeInteraction();
    await stop.handler(interaction as unknown as StopInteraction);
    recording.wasStartedHere.mockReturnValue(false);
    expect(interaction.followUp).toHaveBeenLastCalledWith({
      content: UNFINISHED,
      flags: MessageFlags.Ephemeral,
    });
  });

  it.each([
    ["nothing-open", "No recording is currently in progress."],
    [
      "unlisted",
      "Libby isn't recording right now. She can't check yet whether an earlier recording is still open, but will keep trying. If she starts recording again, use `/stop` again.",
    ],
  ])("claims no recording was saved when the result is %s", async (result, reply) => {
    recording.getActiveSession.mockReturnValue(null);
    recording.getUnfinishedShutdown.mockReturnValue(
      Object.assign(
        vi.fn(async () => ({ outcome: result })),
        { unsure: true },
      ),
    );
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    // Nor that it is being saved.
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(reply);
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  describe("when recovery gets to the earlier recording at once", () => {
    // What its next try does, which /stop doesn't wait ten minutes for.
    async function stopDuring(attempt: () => void, interaction = fakeInteraction()) {
      recording.getActiveSession.mockReturnValue(null);
      beginRecovery(recoveringBot());
      const recovered = keepTrying("guild-1", [600_000], async () => {
        attempt();
        return true;
      });
      firstTryDone("guild-1");
      try {
        await stop.handler(interaction as unknown as StopInteraction);
        await recovered;
      } finally {
        endRecovery("guild-1");
      }
      return interaction;
    }

    it("says what became of it", async () => {
      let toldByStop = false;
      const interaction = await stopDuring(() => {
        toldByStop = noteClosed("guild-1", { sessionId: "session-9", outcome: "recap" });
      });
      // So recovery doesn't say it as well.
      expect(toldByStop).toBe(true);
      expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
        content:
          "Libby has saved the previous recording. The recap will be posted here when it's ready.",
      });
    });

    it("says only that they stopped when there were several", async () => {
      const interaction = await stopDuring(() => {
        noteClosed("guild-1", { sessionId: "session-8", outcome: "recap" });
        noteClosed("guild-1", { sessionId: "session-9", outcome: "failed" });
      });
      expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
        content: "The previous recording has stopped.",
      });
    });

    it("says so when there was none", async () => {
      const interaction = await stopDuring(() => {});
      expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(
        "No recording is currently in progress.",
      );
    });

    it("says it too when recovery is over before the reply is deferred", async () => {
      const interaction = fakeInteraction();
      interaction.deferReply.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(600_000);
        endRecovery("guild-1");
      });
      await stopDuring(
        () => noteClosed("guild-1", { sessionId: "session-9", outcome: "recap" }),
        interaction,
      );
      expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
        content:
          "Libby has saved the previous recording. The recap will be posted here when it's ready.",
      });
    });

    it("stops it once it is resumed, though Discord takes no answer any more", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const end = vi.fn(async () => "recap" as const);
      const interaction = fakeInteraction();
      interaction.deferReply.mockRejectedValue(new Error("Unknown interaction"));
      interaction.editReply.mockRejectedValue(new Error("Unknown interaction"));
      await stopDuring(() => activeSession(end), interaction);
      expect(end).toHaveBeenCalledOnce();
    });

    it("refuses someone who may not stop it, once it is resumed", async () => {
      const end = vi.fn(async () => "recap" as const);
      db.getCampaignMeta.mockResolvedValue({
        guildId: "guild-1",
        name: "The Sunken Library",
        dmId: "dm-1",
        recordingControl: "dm",
      });
      const interaction = await stopDuring(() => activeSession(end));
      expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(
        "Libby found the earlier recording still open and hasn't ended it. Libby only lets the DM of **The Sunken Library** stop recording.",
      );
      expect(end).not.toHaveBeenCalled();
    });

    it("never ends a recording that a /start began since", async () => {
      const end = vi.fn(async () => "recap" as const);
      recording.wasStartedHere.mockReturnValue(true);
      const interaction = await stopDuring(() => activeSession(end));
      recording.wasStartedHere.mockReturnValue(false);
      expect(end).not.toHaveBeenCalled();
      // Not that nothing is recorded.
      expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(
        "There's no earlier recording left to stop, but a new one has started since. If you meant the new one, use `/stop` again.",
      );
    });

    it("says that a new recording is only starting while Libby isn't in voice for it", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const joining = () => {
        activeSession(vi.fn(async () => "recap" as const));
        const session = recording.getActiveSession();
        recording.getActiveSession.mockReturnValue({ ...session, inVoice: false });
        recording.wasStartedHere.mockReturnValue(true);
      };
      const first = await stopDuring(joining);
      expect(first.editReply).toHaveBeenLastCalledWith(
        "There's no earlier recording left to stop, but a new one is starting. If you meant the new one, use `/stop` again.",
      );
      recording.wasStartedHere.mockReturnValue(false);

      const retry = vi.fn(async () => {
        joining();
        throw new Error("no answer");
      });
      const second = await stopDuring(() => recording.getUnfinishedShutdown.mockReturnValue(retry));
      recording.wasStartedHere.mockReturnValue(false);
      expect(second.editReply).toHaveBeenLastCalledWith(
        "Libby couldn't save the earlier recording yet, but she'll keep trying. A new recording is starting. If you meant the new one, use `/stop` again.",
      );
    });

    it("doesn't have people retry with what would end a newer recording", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const end = vi.fn(async () => "recap" as const);
      const retry = vi.fn(async () => {
        activeSession(end);
        recording.wasStartedHere.mockReturnValue(true);
        throw new Error("no answer");
      });
      const interaction = await stopDuring(() =>
        recording.getUnfinishedShutdown.mockReturnValue(retry),
      );
      recording.wasStartedHere.mockReturnValue(false);
      expect(end).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenLastCalledWith(
        "Libby couldn't save the earlier recording yet, but she'll keep trying. A new recording has started since. If you meant the new one, use `/stop` again.",
      );
    });

    it("retries the shutdown when it was given up on", async () => {
      const retry = vi.fn(async () => ({ outcome: "failed", sessionId: "session-9" }));
      await stopDuring(() => recording.getUnfinishedShutdown.mockReturnValue(retry));
      expect(retry).toHaveBeenCalledExactlyOnceWith(true);
    });
  });

  it.each([
    ["", false],
    [", with recovery still trying", true],
  ])("answers when the shutdown finishes while the reply is deferred%s", async (_case, trying) => {
    recording.getActiveSession.mockReturnValue(null);
    const retry = vi.fn(async () => ({ outcome: "recap", sessionId: "session-9" }));
    recording.getUnfinishedShutdown.mockReturnValue(retry);
    if (trying) beginRecovery(recoveringBot());
    const interaction = fakeInteraction();
    interaction.deferReply.mockImplementation(async () => {
      recording.getUnfinishedShutdown.mockReturnValue(null);
    });
    try {
      await stop.handler(interaction as unknown as StopInteraction);
    } finally {
      endRecovery("guild-1");
    }

    expect(retry).toHaveBeenCalledExactlyOnceWith(true);
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
      content:
        "Libby has saved the previous recording. The recap will be posted here when it's ready.",
    });
  });

  it("doesn't say nothing records while recovery may still resume a recording", async () => {
    recording.getActiveSession.mockReturnValue(null);
    const finish = vi.fn(async () => ({ outcome: "nothing-open" }));
    recording.getUnfinishedShutdown.mockReturnValue(Object.assign(finish, { unsure: true }));
    beginRecovery(recoveringBot());
    try {
      const interaction = fakeInteraction();
      await stop.handler(interaction as unknown as StopInteraction);

      expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^Libby isn't recording right now\. She can't check yet/),
      );
    } finally {
      endRecovery("guild-1");
    }
  });

  it("says after a few seconds that she is checking, and then what she found", async () => {
    recording.getActiveSession.mockReturnValue(null);
    stopMark.noteStopAsked.mockReturnValueOnce(true);
    beginRecovery(recoveringBot());
    const attempt = Promise.withResolvers<boolean>();
    void keepTrying("guild-1", [600_000], () => attempt.promise);
    firstTryDone("guild-1");
    const interaction = fakeInteraction();
    try {
      const handled = stop.handler(interaction as unknown as StopInteraction);
      await vi.advanceTimersByTimeAsync(2_900);
      expect(interaction.editReply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(interaction.editReply).toHaveBeenLastCalledWith(
        "Libby isn't recording right now. She's checking whether an earlier recording is still open, and will say here what she finds.",
      );
      attempt.resolve(false);
      await handled;
    } finally {
      endRecovery("guild-1");
    }
    expect(interaction.editReply.mock.calls.slice(1)).toEqual([
      [
        "Libby isn't recording right now. She can't check yet whether an earlier recording is still open, but will keep trying. She'll remember that you asked. If there is one and you're allowed to stop it, she'll end it as soon as she can check.",
      ],
    ]);
  });

  describe("with recovery at an earlier recording", () => {
    const RECAP =
      "Libby has saved the previous recording. The recap will be posted here when it's ready.";

    async function stopAll(interactions: ReturnType<typeof fakeInteraction>[], waitMs = 0) {
      recording.getActiveSession.mockReturnValue(null);
      const handled = interactions.map((interaction) =>
        stop.handler(interaction as unknown as StopInteraction),
      );
      await vi.advanceTimersByTimeAsync(waitMs);
      await Promise.all(handled);
    }

    it("says after half a minute that she found it and is still saving it", async () => {
      beginRecovery(recoveringBot());
      const closed = noteClosing("guild-1", "session-9");
      const interaction = fakeInteraction();
      try {
        await stopAll([interaction], 30_000);
      } finally {
        closed();
        endRecovery("guild-1");
      }
      expect(interaction.editReply.mock.calls).toEqual([
        [CHECKING_REPLY],
        ["Recording has already stopped. Libby is still saving it."],
      ]);
      expect(interaction.followUp).not.toHaveBeenCalled();
    });

    it("doesn't say that recording has stopped once a new one has begun meanwhile", async () => {
      beginRecovery(recoveringBot());
      const closed = noteClosing("guild-1", "session-9");
      const end = vi.fn(async () => "recap" as const);
      const interaction = fakeInteraction();
      recording.getActiveSession.mockReturnValue(null);
      try {
        const handled = stop.handler(interaction as unknown as StopInteraction);
        await vi.advanceTimersByTimeAsync(10_000);
        activeSession(end);
        recording.wasStartedHere.mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(20_000);
        await handled;
      } finally {
        closed();
        endRecovery("guild-1");
        recording.wasStartedHere.mockReturnValue(false);
      }
      expect(interaction.editReply.mock.calls).toEqual([
        [CHECKING_REPLY],
        [
          "There's no earlier recording left to stop, but a new one has started since. If you meant the new one, use `/stop` again.",
        ],
      ]);
      expect(end).not.toHaveBeenCalled();
    });

    it.each([
      ["when that is what it is about", null, true],
      ["unless it retries a shutdown", "shutdown", false],
      ["unless it is about a /start", "start", false],
    ])("takes on telling everyone what recovery closes, %s", async (_when, other, tells) => {
      beginRecovery(recoveringBot());
      const start =
        other === "start"
          ? new StartAttempt(recoveringBot(), "guild-1", voiceChannel as never, async () => {})
          : null;
      if (other === "shutdown") {
        recording.getUnfinishedShutdown.mockReturnValue(shutdownOf(async () => "recap"));
      }
      recording.getActiveSession.mockReturnValue(null);
      try {
        const handled = stop.handler(fakeInteraction() as unknown as StopInteraction);
        await vi.advanceTimersByTimeAsync(0);
        expect(noteClosed("guild-1", { sessionId: "session-9", outcome: "recap" })).toBe(tells);
        start?.close();
        await vi.advanceTimersByTimeAsync(30_000);
        await handled;
      } finally {
        endRecovery("guild-1");
      }
    });

    it("tells everyone what became of it when only what follows takes longer", async () => {
      beginRecovery(recoveringBot());
      noteClosed("guild-1", { sessionId: "session-9", outcome: "recap" });
      const interaction = fakeInteraction();
      try {
        await stopAll([interaction], 30_000);
      } finally {
        endRecovery("guild-1");
      }
      expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({ content: RECAP });
    });

    it.each(["recovery", "a shutdown to retry"])(
      "tells everyone once, and whoever else asked privately: %s",
      async (what) => {
        const interactions = [fakeInteraction(), fakeInteraction(), fakeInteraction()];
        if (what === "recovery") {
          beginRecovery(recoveringBot());
          noteClosed("guild-1", { sessionId: "session-9", outcome: "recap" });
        } else {
          const result = { outcome: "recap", sessionId: "session-9" };
          recording.getUnfinishedShutdown.mockReturnValue(vi.fn(async () => result));
        }
        try {
          await stopAll(interactions, 30_000);
        } finally {
          endRecovery("guild-1");
        }
        expect(interactions.flatMap(({ followUp }) => followUp.mock.calls)).toEqual([
          [{ content: RECAP }],
        ]);
        for (const { editReply } of interactions) expect(editReply).toHaveBeenLastCalledWith(RECAP);
      },
    );

    it("lets the next one tell everyone when Discord refuses the first", async () => {
      beginRecovery(recoveringBot());
      noteClosed("guild-1", { sessionId: "session-9", outcome: "recap" });
      const [first, second] = [fakeInteraction(), fakeInteraction()];
      first.followUp.mockRejectedValue(new Error("Missing Access"));
      try {
        await stopAll([first], 30_000);
        await stopAll([second], 30_000);
      } finally {
        endRecovery("guild-1");
      }
      expect(second.followUp).toHaveBeenCalledExactlyOnceWith({ content: RECAP });
    });
  });

  it("says the same while it looks for sessions it couldn't list", async () => {
    recording.getActiveSession.mockReturnValue(null);
    stopMark.noteStopAsked.mockReturnValueOnce(true);
    const looked = Promise.withResolvers<{ outcome: "unlisted" }>();
    recording.getUnfinishedShutdown.mockReturnValue(
      Object.assign(() => looked.promise, { unsure: true }),
    );
    const interaction = fakeInteraction();
    const handled = stop.handler(interaction as unknown as StopInteraction);
    await vi.advanceTimersByTimeAsync(3_000);
    looked.resolve({ outcome: "unlisted" });
    await handled;
    expect(interaction.editReply.mock.calls).toEqual([
      [CHECKING_REPLY],
      [unknownRecordingReply(true)],
    ]);
  });

  it("is remembered while recovery may still resume a recording", async () => {
    recording.getActiveSession.mockReturnValue(null);
    beginRecovery(recoveringBot());
    const attempt = vi.fn(async () => false);
    void keepTrying("guild-1", [600_000], attempt);
    firstTryDone("guild-1");
    try {
      const interaction = fakeInteraction();
      await stop.handler(interaction as unknown as StopInteraction);

      // At once, rather than in ten minutes.
      expect(attempt).toHaveBeenCalledOnce();
      expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^Libby isn't recording right now\. She can't check yet/),
      );
      const mayStop = vi.fn(async () => true);
      await expect(stopWasAsked("guild-1", "s1", mayStop)).resolves.toBe(true);
      expect(mayStop).toHaveBeenCalledWith("player-1", expect.any(Number));
      // For another process too, and before Discord takes its time to answer.
      expect(stopMark.noteStopAsked).toHaveBeenCalledExactlyOnceWith("guild-1", "player-1");
      expect(stopMark.noteStopAsked.mock.invocationCallOrder[0]!).toBeLessThan(
        interaction.deferReply.mock.invocationCallOrder[0]!,
      );
    } finally {
      endRecovery("guild-1");
    }
  });

  it.each([
    [
      "recap",
      "Libby has saved the previous recording. The recap will be posted here when it's ready.",
    ],
    [
      "failed",
      "The previous recording has stopped. Libby couldn't transcribe this session and is looking into it.",
    ],
    ["unknown", "The previous recording has stopped."],
  ] as const)(
    "retries an unfinished shutdown and says how it went: %s",
    async (outcome, message) => {
      recording.getActiveSession.mockReturnValue(null);
      const retry = vi.fn(async () => ({ outcome, sessionId: "session-9" }));
      recording.getUnfinishedShutdown.mockReturnValue(retry);
      const interaction = fakeInteraction();

      await stop.handler(interaction as unknown as StopInteraction);

      expect(retry).toHaveBeenCalledExactlyOnceWith(true);
      expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      expect(interaction.editReply).toHaveBeenNthCalledWith(
        1,
        "Recording has already stopped. Libby is still saving it.",
      );
      expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({ content: message });
    },
  );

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
