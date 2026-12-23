import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StopOutcome } from "./stop-outcome.ts";

const db = vi.hoisted(() => ({ setRecordingNoticeMessage: vi.fn(async () => {}) }));
vi.mock("@rainbot/db", () => db);
const recordingNotice = vi.hoisted(() => ({
  closeRecordingNotice: vi.fn(async () => true),
  tellPlayersReply: (reply: string, one: boolean) => `${reply} Tell them (one channel: ${one}).`,
}));
vi.mock("./recording-notice.ts", () => recordingNotice);
const stopReport = vi.hoisted(() => ({ reportOutcome: vi.fn(async () => {}) }));
vi.mock("./stop-report.ts", () => stopReport);

const { postStartNotice } = await import("./start-notice.ts");
const { getActiveSession, setActiveSession } = await import("./recording.ts");

const STARTED = {
  guildId: "guild-1",
  sessionId: "s1",
  runId: "run-1",
  channelId: "text-1",
  voiceChannelId: "voice-1",
};
const NOTICE = { embeds: [], components: [], allowedMentions: { parse: [] } } as never;
const REPLY = "Libby started recording.";
const refusal = (status = 403) => Object.assign(new Error("Missing Access"), { status });
const down = () => Object.assign(new Error("Service Unavailable"), { status: 503 });

type Send = () => Promise<{ id: string }>;
// What each channel does with a message. One left out doesn't exist (null).
let sends: Record<string, Send>;
const sent: string[] = [];
const replies: unknown[] = [];
let editFails: (content: unknown) => boolean;
const takes =
  (id: string): Send =>
  async () => ({ id });
const refuses =
  (status?: number): Send =>
  async () => {
    throw refusal(status);
  };

const end = vi.fn(async () => {
  setActiveSession("guild-1", null);
  return "recap" as const;
});
const postTo = vi.fn();
const record = (settled: StopOutcome | null = null) =>
  setActiveSession("guild-1", {
    sessionId: "s1",
    end,
    postTo,
    closed: Promise.resolve("recap"),
    settled: Promise.resolve(settled),
    lastedMs: () => 3 * 60_000,
    stopTold: () => false,
  } as never);

// answers: whether Discord takes the private answer to /start. The public one
// always fails here, unless followUp says otherwise.
function start({
  answers = false,
  followUp = refuses(),
  session = getActiveSession("guild-1"),
  channelId = "text-1",
} = {}) {
  const client = {
    channels: {
      fetch: vi.fn(async (id: string) => {
        const send = sends[id];
        if (!send) return null;
        return { isSendable: () => true, send: () => (sent.push(id), send()) };
      }),
    },
  };
  return postStartNotice(
    {
      commandName: "start",
      client: client as never,
      editReply: async (content) => {
        replies.push(content);
        if (!answers || editFails(content)) throw new Error("Unknown interaction");
      },
      followUp,
      deleteReply: async () => {},
    },
    NOTICE,
    { ...STARTED, session, channelId },
    REPLY,
  );
}
const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  for (const level of ["error", "warn"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
  sent.length = 0;
  replies.length = 0;
  editFails = () => false;
  sends = {};
  record();
});
afterEach(() => {
  setActiveSession("guild-1", null);
  vi.useRealTimers();
});

describe("postStartNotice", () => {
  it("posts nothing more once the public answer is out", async () => {
    sends = { "text-1": takes("n2") };
    await start({ answers: true, followUp: takes("n1") });
    await wait(60_000);
    expect(sent).toEqual([]);
    expect(db.setRecordingNoticeMessage).toHaveBeenCalledExactlyOnceWith("run-1", "n1", undefined);
    expect(recordingNotice.closeRecordingNotice).not.toHaveBeenCalled();
  });

  it("goes on trying the channel while Discord is down", async () => {
    const send = vi.fn(takes("n2")).mockRejectedValueOnce(down()).mockRejectedValueOnce(down());
    sends = { "text-1": send, "voice-1": takes("n3") };
    await start();
    await wait(60_000);
    expect(sent).toEqual(["text-1", "text-1", "text-1"]);
    expect(db.setRecordingNoticeMessage).toHaveBeenCalledExactlyOnceWith("run-1", "n2", undefined);
    expect(postTo).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it("stops trying once the recording has ended", async () => {
    sends = { "text-1": vi.fn(takes("n2")).mockRejectedValueOnce(down()) };
    await start();
    setActiveSession("guild-1", null);
    await wait(60_000);
    expect(sent).toEqual(["text-1"]);
  });

  it.each([
    ["refuses it", { "text-1": refuses() }],
    ["was deleted", { "text-1": refuses(404) }],
    ["can't be found", {}],
  ])("uses the voice channel's chat when the channel %s", async (_why, channels) => {
    sends = { ...channels, "voice-1": takes("n3") };
    await start({ answers: true });
    await wait(60_000);
    expect(sent.filter((id) => id === "voice-1")).toHaveLength(1);
    // So that it can be edited, and the recap's link is seen.
    expect(db.setRecordingNoticeMessage).toHaveBeenCalledExactlyOnceWith("run-1", "n3", "voice-1");
    expect(postTo).toHaveBeenCalledExactlyOnceWith("voice-1");
    // The players can read it there.
    expect(replies).toEqual([REPLY]);
    expect(end).not.toHaveBeenCalled();
  });

  it("goes on trying the voice channel's chat while only that is down", async () => {
    sends = {
      "text-1": refuses(),
      "voice-1": vi.fn(takes("n3")).mockRejectedValueOnce(down()),
    };
    await start();
    await wait(10_000);
    expect(db.setRecordingNoticeMessage).toHaveBeenCalledExactlyOnceWith("run-1", "n3", "voice-1");
    expect(end).not.toHaveBeenCalled();
  });

  it("records on when both refuse but the person who ran /start was told", async () => {
    sends = { "text-1": refuses(), "voice-1": refuses() };
    await start({ answers: true });
    await wait(24 * 60 * 60_000);
    // That answer stays, so it isn't the notice, which says that she is recording.
    expect(replies).toEqual([REPLY, `${REPLY} Tell them (one channel: false).`]);
    // It doesn't keep asking.
    expect(sent).toEqual(["text-1", "voice-1"]);
    expect(end).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("only the person"),
    );
  });

  it("records on when asking them to tell the players fails", async () => {
    sends = { "text-1": refuses(), "voice-1": refuses() };
    // The answer went out; Discord then refuses to change it.
    editFails = (content) => content !== REPLY;
    await start({ answers: true });
    // Without a catch this is an unhandled rejection, which fails the run here
    // and ends the bot, and every recording with it, in production.
    await wait(60_000);
    expect(replies).toHaveLength(2);
    expect(end).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("could not ask to tell the players of s1"),
      expect.any(Error),
    );
  });

  it("knows when /start was run in the voice channel's own chat", async () => {
    sends = { "voice-1": refuses() };
    await start({ answers: true, channelId: "voice-1" });
    await wait();
    expect(sent).toEqual(["voice-1"]);
    expect(replies.at(-1)).toBe(`${REPLY} Tell them (one channel: true).`);
  });

  it("asks nothing of them while Discord is only down, or once the recording has ended", async () => {
    sends = { "text-1": vi.fn(refuses()).mockRejectedValue(down()), "voice-1": refuses() };
    await start({ answers: true });
    await wait(60_000);
    sends["text-1"] = async () => {
      setActiveSession("guild-1", null);
      throw refusal();
    };
    await wait(60_000);
    expect(replies).toEqual([REPLY]);
  });

  it("ends the recording when nobody at all could be told", async () => {
    sends = { "text-1": refuses() };
    end.mockRejectedValueOnce(new Error("database down"));
    await start();
    await wait();
    expect(end).toHaveBeenCalledOnce();
  });

  it("never ends another recording of the server", async () => {
    sends = {
      "text-1": async () => {
        setActiveSession("guild-1", { sessionId: "s2", end } as never);
        throw refusal();
      },
      "voice-1": refuses(),
    };
    await start();
    await wait(60_000);
    expect(end).not.toHaveBeenCalled();
  });

  it.each([
    ["the channel", false],
    ["the answer", true],
  ])("says it stopped when /stop came while %s was being posted", async (_where, answers) => {
    const post = async () => {
      setActiveSession("guild-1", null);
      return { id: "n2" };
    };
    sends = { "text-1": post };
    await start({ answers, followUp: post });
    await wait();
    expect(recordingNotice.closeRecordingNotice).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "run-1",
      "Libby is saving the audio.",
      { durationMs: 3 * 60_000, onlyIfSaying: [] },
    );
    expect(stopReport.reportOutcome).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { runId: "run-1", sessionId: "s1" },
      "recap",
      { durationMs: 3 * 60_000 },
    );
  });

  it("then says what became of it once its last uploads have ended", async () => {
    record("silent");
    const post = async () => {
      setActiveSession("guild-1", null);
      return { id: "n2" };
    };
    await start({ answers: true, followUp: post });
    await wait();
    expect(stopReport.reportOutcome.mock.calls.map((call: unknown[]) => call.slice(2))).toEqual([
      ["recap", { durationMs: 3 * 60_000 }],
      ["silent", { durationMs: 3 * 60_000 }],
    ]);
  });

  it.each([true, false])(
    "tries to save where the notice is until it is saved (still recording then: %s)",
    async (recording) => {
      sends = { "text-1": refuses(), "voice-1": takes("n3") };
      for (let i = 0; i < 6; i++) {
        db.setRecordingNoticeMessage.mockRejectedValueOnce(new Error("database down"));
      }
      await start();
      await wait(60_000);
      expect(recordingNotice.closeRecordingNotice).not.toHaveBeenCalled();
      if (!recording) setActiveSession("guild-1", null);
      await wait(10 * 60_000);
      expect(db.setRecordingNoticeMessage).toHaveBeenCalledTimes(7);
      expect(db.setRecordingNoticeMessage).toHaveBeenLastCalledWith("run-1", "n3", "voice-1");
      // Posted once all the same.
      expect(sent).toEqual(["text-1", "voice-1"]);
      const times = recording ? 0 : 1;
      expect(recordingNotice.closeRecordingNotice).toHaveBeenCalledTimes(times);
      expect(stopReport.reportOutcome).toHaveBeenCalledTimes(times);
    },
  );
});
