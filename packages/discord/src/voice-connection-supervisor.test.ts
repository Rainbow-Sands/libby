import { EventEmitter } from "node:events";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getVoiceConnection,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
  type DiscordGatewayAdapterCreator,
} from "@discordjs/voice";
import {
  DENIED_REASON,
  forgetOwnLeaves,
  joinRecordingVoiceChannel,
  NOT_RESUMED_REASON,
  REMOVED_REASON,
  restartedMessage,
  superviseVoiceConnection,
  VOICE_LOST_WARNING,
  voiceRejoinedMessage,
  voiceLostNotice,
  type RecordingVoiceConnection,
  type VoiceConnectionSupervisor,
  type VoiceRestart,
} from "./voice-connection.ts";

import type { Company } from "./session-company.ts";

const VOICE_REJOINED_MESSAGE = voiceRejoinedMessage(false);
const guildId = "guild-1";
const timings = {
  reconnectGraceMs: 20,
  readyTimeoutMs: 20,
  rejoinBackoffMs: 1,
  maxRejoinBackoffMs: 2,
  maxFirstWaitMs: 1,
  gatewayPollMs: 1,
  stillOpenTimeoutMs: 20,
};
const HOUR = 60 * 60_000;
const TOO_LONG = "Libby lost the connection to the voice channel for more than 6 hours";
const STRANGERS =
  "Libby lost the connection to the voice channel. Nobody from this session was there when Libby got back";

function supervise(
  connection: RecordingVoiceConnection,
  options: Partial<VoiceConnectionSupervisor> = {},
) {
  const handlers = {
    notify: vi.fn(),
    onLost: vi.fn(),
    onClosed: vi.fn(),
    gatewayUp: () => true,
    rejoinable: () => ({ channelId: "channel-1" }),
    stillOpen: async () => true,
    company: (): Company => "known",
    onUnconfirmed: vi.fn(),
    onResumed: vi.fn(),
    onAway: vi.fn(),
    timings,
    ...options,
  };
  return { ...handlers, ...superviseVoiceConnection(connection, "test", handlers) };
}

// Asleep, the computer's performance.now() stands still, unlike its uptime. A
// little longer than asked, as rounding can make it less than a limit it is
// meant to reach.
function sleepFor(ms: number) {
  const uptime = os.uptime();
  vi.spyOn(os, "uptime").mockReturnValue(uptime + (ms + 10) / 1_000);
}

function restarted(alreadyAnnounced = false) {
  return {
    awaySince: new Date(Date.now() - 30_000),
    campaignName: "The Sunken Library",
    alreadyAnnounced: () => alreadyAnnounced,
    onAnnounced: vi.fn(),
    onWarning: vi.fn(),
  } satisfies VoiceRestart;
}

function fakeNetworking() {
  return Object.assign(new EventEmitter(), { state: { code: 0 }, destroy: () => {} });
}

function setState(connection: RecordingVoiceConnection, state: Record<string, unknown>) {
  connection.state = { ...connection.state, ...state } as typeof connection.state;
}

function becomeReady(connection: RecordingVoiceConnection) {
  setState(connection, { status: VoiceConnectionStatus.Ready, networking: fakeNetworking() });
}

function disconnect(connection: RecordingVoiceConnection, closeCode = 4014) {
  setState(connection, {
    status: VoiceConnectionStatus.Disconnected,
    reason: VoiceConnectionDisconnectReason.WebSocketClose,
    closeCode,
  });
}

/**
 * A gateway adapter whose join payloads either fail (adapter unavailable) or
 * succeed and, if `readyOnJoin`, bring the connection to Ready shortly after.
 */
function connect({
  adapterUp = (): boolean => true,
  readyOnJoin = (): boolean => false,
  onJoin = () => {},
}: { adapterUp?: () => boolean; readyOnJoin?: () => boolean; onJoin?: () => void } = {}) {
  const joins: (string | null)[] = [];
  let connection: RecordingVoiceConnection | undefined;
  let gateway: Parameters<DiscordGatewayAdapterCreator>[0] | undefined;
  const adapterCreator: DiscordGatewayAdapterCreator = (methods) => {
    gateway = methods;
    return {
      sendPayload: (payload: any) => {
        if (!adapterUp()) return false;
        const channelId = payload.d.channel_id as string | null;
        joins.push(channelId);
        if (connection && channelId) onJoin();
        // The first join is answered by connect() itself.
        if (connection && channelId && readyOnJoin())
          setTimeout(() => connection && becomeReady(connection), 1);
        return true;
      },
      destroy: () => {},
    };
  };
  // The bot's own voice state, as Discord sends it on a move or a kick.
  const voiceState = (channelId: string | null) =>
    gateway!.onVoiceStateUpdate({ guild_id: guildId, channel_id: channelId } as any);
  // Discord's other answer to a request to join. The library then connects anew.
  const voiceServer = () =>
    gateway!.onVoiceServerUpdate({ guild_id: guildId, token: "t", endpoint: "127.0.0.1:1" } as any);
  connection = joinRecordingVoiceChannel(
    { channelId: "channel-1", guildId, adapterCreator, selfDeaf: false },
    "session-1",
  );
  voiceState("channel-1");
  becomeReady(connection);
  joins.length = 0;
  return { connection, joins, voiceState, voiceServer };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(forgetOwnLeaves);

afterEach(() => {
  // Destroying a still-supervised connection logs that it was lost.
  vi.spyOn(console, "error").mockImplementation(() => {});
  const connection = getVoiceConnection(guildId);
  if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
    connection.destroy();
  }
  vi.restoreAllMocks();
});

describe("superviseVoiceConnection", () => {
  it("a bare connection stays disconnected after its voice session is invalidated", async () => {
    const { connection } = connect();
    disconnect(connection);
    await sleep(100);
    expect(connection.state.status).toBe(VoiceConnectionStatus.Disconnected);
  });

  it("lets the library reconnect by itself, without rejoining or warning", async () => {
    const { connection, joins } = connect();
    const notify = vi.fn();
    const onLost = vi.fn();
    supervise(connection, { notify, onLost });

    disconnect(connection);
    // A channel move: Discord sends the new voice server, the library reconnects.
    setState(connection, { status: VoiceConnectionStatus.Connecting });
    becomeReady(connection);
    await sleep(100);

    expect(joins).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();
  });

  it("rejoins the channel when the connection stays disconnected, and says so", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { connection, joins } = connect({ readyOnJoin: () => true });
    const notify = vi.fn();
    const onLost = vi.fn();
    supervise(connection, { notify, onLost });

    disconnect(connection);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));

    expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
    expect(joins).toEqual(["channel-1"]);
    expect(notify.mock.calls).toEqual([[VOICE_LOST_WARNING], [VOICE_REJOINED_MESSAGE]]);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("keeps rejoining while the gateway refuses to send", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    // The first join payload is the initial join; the first rejoin fails.
    let payloads = 0;
    const { connection, joins } = connect({
      adapterUp: () => ++payloads !== 2,
      readyOnJoin: () => true,
    });
    const onLost = vi.fn();
    supervise(connection, { notify: vi.fn(), onLost });

    disconnect(connection);
    await vi.waitFor(() => expect(connection.state.status).toBe(VoiceConnectionStatus.Ready));
    expect(joins).toEqual(["channel-1"]);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("keeps rejoining however often it fails, and warns once", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    let answering = false;
    const { connection, joins } = connect({ readyOnJoin: () => answering });
    const { notify, onLost } = supervise(connection, {
      timings: { ...timings, readyTimeoutMs: 1 },
    });

    disconnect(connection);
    await vi.waitFor(() => expect(joins.length).toBeGreaterThan(20));
    expect(onLost).not.toHaveBeenCalled();
    expect(vi.mocked(notify).mock.calls).toEqual([[VOICE_LOST_WARNING]]);

    answering = true;
    await vi.waitFor(() =>
      expect(vi.mocked(notify).mock.calls).toEqual([
        [VOICE_LOST_WARNING],
        [VOICE_REJOINED_MESSAGE],
      ]),
    );
    expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
  });

  it("waits out a gateway outage of hours, then rejoins at once", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      let up = true;
      const { connection, joins } = connect({ adapterUp: () => up, readyOnJoin: () => true });
      const stillOpen = vi.fn(async () => true);
      const { onLost, onClosed } = supervise(connection, {
        gatewayUp: () => up,
        stillOpen,
        timings: undefined,
      });

      up = false;
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(joins).toEqual([]);
      expect(stillOpen).not.toHaveBeenCalled();
      expect(onLost).not.toHaveBeenCalled();

      up = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(joins).toEqual(["channel-1"]);
      expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
      expect(onLost).not.toHaveBeenCalled();
      expect(onClosed).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("warns again after an outage that kept the first warning from being posted", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let up = true;
    const { connection } = connect({ adapterUp: () => up });
    up = false;
    const notify = vi.fn(async () => {
      if (!up) throw new Error("network down");
    });
    supervise(connection, { notify, gatewayUp: () => up });

    disconnect(connection);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    await sleep(20);
    expect(notify).toHaveBeenCalledTimes(1);
    up = true;
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(notify).toHaveBeenLastCalledWith(VOICE_LOST_WARNING);
  });

  it("takes back a warning that lands after it said it is back", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { connection } = connect({ readyOnJoin: () => true });
    const events: string[] = [];
    const notify = async (message: string) => {
      if (message !== VOICE_LOST_WARNING) return void events.push("back");
      await sleep(100);
      events.push("warned");
      return async () => events.push("took back the warning");
    };
    supervise(connection, { notify });

    disconnect(connection);
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events).toEqual(["back", "warned", "took back the warning"]);
  });

  describe("after a long outage", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => vi.useRealTimers());

    // The gateway and voice drop together for `ms`; then the gateway is back.
    async function outage(ms: number, options: Partial<VoiceConnectionSupervisor> = {}) {
      let up = true;
      const { connection, joins } = connect({ adapterUp: () => up, readyOnJoin: () => true });
      const voice = supervise(connection, {
        gatewayUp: () => up,
        timings: undefined,
        ...options,
      });
      up = false;
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(ms);
      up = true;
      await vi.advanceTimersByTimeAsync(3_000);
      return { ...voice, connection, joins };
    }

    it("records again when someone from the session is there, and says so as it is back", async () => {
      const { notify, onUnconfirmed, onResumed, onLost, mayRecord, joins } = await outage(HOUR);
      expect(onUnconfirmed).toHaveBeenCalledTimes(1);
      expect(joins).toEqual(["channel-1"]);
      expect(mayRecord()).toBe(true);
      expect(onResumed).toHaveBeenCalledTimes(1);
      expect(vi.mocked(notify).mock.lastCall).toEqual([VOICE_REJOINED_MESSAGE]);
      expect(onLost).not.toHaveBeenCalled();
    });

    it("ends without joining when only other people are there", async () => {
      const { onLost, onResumed, mayRecord, joins } = await outage(HOUR, {
        company: () => "strangers",
      });
      expect(joins).toEqual([]);
      expect(mayRecord()).toBe(false);
      expect(onResumed).not.toHaveBeenCalled();
      expect(onLost).toHaveBeenCalledExactlyOnceWith(STRANGERS);
    });

    it("does not ask who is there after a short drop", async () => {
      const company = vi.fn((): Company => "strangers");
      const { onUnconfirmed, onLost, joins } = await outage(60_000, { company });
      expect(onUnconfirmed).not.toHaveBeenCalled();
      expect(joins).toEqual(["channel-1"]);
      expect(company).not.toHaveBeenCalled();
      expect(onLost).not.toHaveBeenCalled();
    });

    it("asks after a drop of seconds too when Discord started a new gateway session", async () => {
      let up = true;
      const { connection, joins } = connect({ adapterUp: () => up, readyOnJoin: () => true });
      const { onLost, voiceReplaced } = supervise(connection, {
        gatewayUp: () => up,
        company: () => "strangers",
        timings: undefined,
      });
      up = false;
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(3_000);
      voiceReplaced(null);
      up = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(joins).toEqual([]);
      expect(onLost).toHaveBeenCalledExactlyOnceWith(STRANGERS);
    });

    it("needs nobody when the new gateway session still lists the bot, until voice drops too", async () => {
      const company = vi.fn((): Company => "known");
      const { connection, joins } = connect({ readyOnJoin: () => true });
      const { onLost, voiceReplaced, notify, mayRecord } = supervise(connection, {
        company,
        timings: undefined,
      });
      voiceReplaced("channel-1");
      expect(mayRecord()).toBe(true);
      expect(company).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      // The voice connection notices the same drop a little later.
      await vi.advanceTimersByTimeAsync(30_000);
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(joins).toEqual(["channel-1"]);
      expect(company).toHaveBeenCalled();
      expect(onLost).not.toHaveBeenCalled();
      // A /stop may still have been missed.
      expect(notify).toHaveBeenLastCalledWith(voiceRejoinedMessage(true));
    });

    it.each([
      ["another channel", "channel-2", () => {}],
      [
        "the same channel after voice dropped and came back",
        "channel-1",
        (connection: RecordingVoiceConnection) => {
          setState(connection, { status: VoiceConnectionStatus.Signalling });
          becomeReady(connection);
        },
      ],
      [
        "the same channel after a voice drop of seconds",
        "channel-1",
        (connection: RecordingVoiceConnection) => disconnect(connection),
      ],
    ])("ends with only other people there when listed in %s", async (_case, listed, before) => {
      const { connection, joins } = connect({ readyOnJoin: () => true });
      const { onUnconfirmed, onLost, voiceReplaced, mayRecord } = supervise(connection, {
        company: () => "strangers",
        rejoinable: () => ({ channelId: listed }),
        timings: undefined,
      });
      before(connection);
      voiceReplaced(listed);
      expect(onUnconfirmed).toHaveBeenCalledTimes(1);
      expect(mayRecord()).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onLost).toHaveBeenCalledExactlyOnceWith(STRANGERS);
      expect(joins).toEqual([]);
    });

    it("checks once the gateway is up when it was down as voice came back", async () => {
      let up = false;
      const { connection } = connect({ adapterUp: () => up });
      const { onLost, voiceReplaced } = supervise(connection, {
        company: () => "strangers",
        gatewayUp: () => up,
        timings: undefined,
      });
      setState(connection, { status: VoiceConnectionStatus.Signalling });
      becomeReady(connection);
      voiceReplaced("channel-1");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onLost).not.toHaveBeenCalled();
      up = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onLost).toHaveBeenCalledExactlyOnceWith(STRANGERS);
    });

    it.each([
      ["someone from the session", "known", true],
      ["only other people", "strangers", false],
      ["nobody yet", "empty", false],
    ] as const)("after a restart, with %s there", async (_who, who, records) => {
      const { connection } = connect();
      const restart = restarted();
      const { onLost, notify, mayRecord } = supervise(connection, {
        company: () => who,
        restart,
        timings: undefined,
      });
      setState(connection, { status: VoiceConnectionStatus.Signalling });
      expect(mayRecord()).toBe(false);
      becomeReady(connection);
      expect(mayRecord()).toBe(records);
      expect(onLost).toHaveBeenCalledTimes(who === "strangers" ? 1 : 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(notify).mock.calls).toEqual(
        records ? [[restartedMessage("The Sunken Library")]] : [],
      );
      expect(restart.onAnnounced).toHaveBeenCalledTimes(records ? 1 : 0);
    });

    it("announces the next restart when Discord took this one's message too late", async () => {
      const { connection } = connect();
      const restart = restarted();
      const taken = Promise.withResolvers<void>();
      const notify = vi.fn(() => Promise.resolve()).mockReturnValueOnce(taken.promise);
      supervise(connection, { company: () => "known", restart, notify, timings: undefined });
      setState(connection, { status: VoiceConnectionStatus.Signalling });
      becomeReady(connection);
      await vi.advanceTimersByTimeAsync(0);
      expect(notify).toHaveBeenCalledOnce();
      setState(connection, { status: VoiceConnectionStatus.Signalling });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(restart.onWarning).toHaveBeenCalledOnce();
      taken.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(restart.onAnnounced).not.toHaveBeenCalled();
    });

    it("waits, out of voice or in it, while it isn't sure who is there", async () => {
      const { connection } = connect();
      let who: "unsure" | "known" = "unsure";
      const { onLost, notify, mayRecord, onResumed } = supervise(connection, {
        company: () => who,
        restart: restarted(),
        timings: undefined,
      });
      setState(connection, { status: VoiceConnectionStatus.Signalling });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      becomeReady(connection);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(mayRecord()).toBe(false);
      expect(onLost).not.toHaveBeenCalled();
      expect(onResumed).not.toHaveBeenCalled();
      who = "known";
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onResumed).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenLastCalledWith(restartedMessage("The Sunken Library"));
    });

    it.each([
      ["before it recorded since a restart", "unsure", NOT_RESUMED_REASON],
      // Then "nothing since the restart" would be untrue.
      ["after", "known", "Libby lost the connection to the voice channel"],
    ] as const)(
      "never says that nobody was there when it can't find out, %s",
      (_when, who, reason) => {
        const { connection } = connect({ readyOnJoin: () => true });
        const { mayRecord, onLost, unsureForGood } = supervise(connection, {
          company: () => who,
          restart: restarted(),
        });
        expect(mayRecord()).toBe(who === "known");
        unsureForGood();
        expect(onLost).toHaveBeenCalledExactlyOnceWith(reason);
      },
    );

    it("has the next return announced once it warned that it was away", async () => {
      const { connection } = connect();
      const restart = restarted(true);
      let forgotten = 0;
      const { notify } = supervise(connection, {
        restart,
        timings: undefined,
        // A crash right after the message must find it forgotten already.
        notify: vi.fn(() => void (forgotten = restart.onWarning.mock.calls.length)),
      });
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(notify).toHaveBeenCalledWith(VOICE_LOST_WARNING);
      expect(forgotten).toBe(1);
    });

    it("doesn't repeat itself after another restart, but reports a later outage", async () => {
      const { connection } = connect({ readyOnJoin: () => true });
      const { notify, mayRecord, onResumed, voiceReplaced } = supervise(connection, {
        restart: restarted(true),
        timings: undefined,
      });
      expect(mayRecord()).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onResumed).toHaveBeenCalledExactlyOnceWith(false);
      expect(notify).not.toHaveBeenCalled();
      voiceReplaced(null);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(vi.mocked(notify).mock.calls).toEqual([
        [VOICE_LOST_WARNING],
        [voiceRejoinedMessage(true)],
      ]);
    });

    it.each([
      ["warned that it was away", (c: RecordingVoiceConnection) => disconnect(c), null],
      ["got a new gateway session", () => {}, "channel-1"],
    ])("repeats itself after another restart if it %s", async (_case, before, listed) => {
      const { connection } = connect({ readyOnJoin: () => true });
      const { notify, mayRecord, voiceReplaced } = supervise(connection, {
        restart: restarted(true),
        timings: undefined,
      });
      before(connection);
      if (listed) voiceReplaced(listed);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mayRecord()).toBe(true);
      expect(notify).toHaveBeenLastCalledWith(restartedMessage("The Sunken Library"));
    });

    it("repeats itself after another restart if nothing was recorded for long", async () => {
      const { connection } = connect({ readyOnJoin: () => true });
      const awaySince = new Date(Date.now() - 3 * 60 * 60_000);
      const { notify, mayRecord } = supervise(connection, {
        restart: { ...restarted(true), awaySince },
        timings: undefined,
      });
      expect(mayRecord()).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(notify).toHaveBeenCalledExactlyOnceWith(restartedMessage("The Sunken Library"));
    });

    it("still posts its return after another drop came before Discord took the message", async () => {
      // The waits are partly random; this one must outlast the first message.
      vi.spyOn(Math, "random").mockReturnValue(0.5);
      let discordUp = true;
      const posted: string[] = [];
      const { connection } = connect({ readyOnJoin: () => true });
      const { voiceReplaced } = supervise(connection, {
        notify: (message) => {
          if (!discordUp) throw new Error("Discord is down");
          posted.push(message);
        },
        timings: undefined,
      });
      voiceReplaced(null);
      await vi.advanceTimersByTimeAsync(100);
      discordUp = false;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
      expect(posted).toEqual([VOICE_LOST_WARNING]);
      // Past the time a new gateway session matters, a drop mended in seconds,
      // during which the retry comes and goes.
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      setState(connection, { status: VoiceConnectionStatus.Signalling });
      await vi.advanceTimersByTimeAsync(0);
      vi.setSystemTime(Date.now() + 60_000);
      await vi.advanceTimersByTimeAsync(10_000);
      discordUp = true;
      becomeReady(connection);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(posted).toEqual([VOICE_LOST_WARNING, voiceRejoinedMessage(true)]);
    });

    it.each([
      ["refuses every connection", false],
      ["closes every connection right after it is up", true],
    ])("doesn't flood the gateway when the voice server %s", async (_case, readyFirst) => {
      const close = () =>
        (connection as unknown as { onNetworkingClose(code: number): void }).onNetworkingClose(
          1006,
        );
      const { connection, joins } = connect({
        // What Discord and the library do after each request to join.
        onJoin: () => {
          setTimeout(() => {
            setState(connection, { status: VoiceConnectionStatus.Connecting });
            if (readyFirst) becomeReady(connection);
            setTimeout(close, 20);
          }, 20);
        },
      });
      supervise(connection, { timings: undefined });
      close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(joins.length).toBeGreaterThan(3);
      expect(joins.length).toBeLessThan(12);
      const inAMinute = joins.length;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      // About one every 30 seconds by then, and the library's own.
      expect(joins.length - inAMinute).toBeLessThan(25);
    });

    it("stops recording at once, and rejoins, when Discord no longer has it in voice", async () => {
      const { connection, joins } = connect({ readyOnJoin: () => true });
      const { onLost, voiceReplaced, notify, mayRecord } = supervise(connection, {
        timings: undefined,
      });
      voiceReplaced(null);
      expect(mayRecord()).toBe(false);
      expect(connection.state.status).toBe(VoiceConnectionStatus.Disconnected);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(joins).toEqual(["channel-1"]);
      expect(mayRecord()).toBe(true);
      expect(onLost).not.toHaveBeenCalled();
      expect(notify).toHaveBeenLastCalledWith(voiceRejoinedMessage(true));
    });

    it("says nothing about recording again for a session closed on its way back", async () => {
      let open = true;
      const { connection } = connect({ readyOnJoin: () => ((open = false), true) });
      const { onClosed, notify } = supervise(connection, {
        stillOpen: async () => open,
        timings: undefined,
      });
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onClosed).toHaveBeenCalledTimes(1);
      expect(vi.mocked(notify).mock.calls).toEqual([[VOICE_LOST_WARNING]]);
    });

    it.each([
      ["known", "joins", ["channel-1"], 0],
      ["strangers", "ends", [], 1],
    ] as const)(
      "waits outside an empty channel, and %s first %s",
      async (first, _what, joined, ended) => {
        let who: Company = "empty";
        const { onLost, joins, notify } = await outage(HOUR, { company: () => who });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(joins).toEqual([]);
        expect(onLost).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalledWith(VOICE_REJOINED_MESSAGE);

        who = first;
        await vi.advanceTimersByTimeAsync(3_000);
        expect(joins).toEqual(joined);
        expect(onLost).toHaveBeenCalledTimes(ended);
      },
    );

    it("checks again when the library reconnected by itself, before anyone is recorded", async () => {
      let who: Company = "strangers";
      const { connection } = connect();
      const { onLost, mayRecord } = supervise(connection, {
        company: () => who,
        timings: undefined,
      });
      setState(connection, { status: VoiceConnectionStatus.Signalling });
      sleepFor(2 * 60_000);
      becomeReady(connection);
      // Synchronously, so not even a packet in the same tick is recorded.
      expect(onLost).toHaveBeenCalledExactlyOnceWith(STRANGERS);
      expect(mayRecord()).toBe(false);
      who = "known";
      expect(mayRecord()).toBe(false);
    });

    it("records nobody while the library's own reconnect has it in an empty channel", async () => {
      let who: Company = "empty";
      const { connection } = connect();
      const { onLost, onResumed, notify, mayRecord } = supervise(connection, {
        company: () => who,
        timings: undefined,
      });
      setState(connection, { status: VoiceConnectionStatus.Signalling });
      sleepFor(2 * 60_000);
      becomeReady(connection);
      expect(mayRecord()).toBe(false);
      expect(onLost).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();

      who = "known";
      expect(mayRecord()).toBe(true);
      expect(onResumed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(notify).toHaveBeenCalledExactlyOnceWith(VOICE_REJOINED_MESSAGE);
    });

    it("rejoins just under 6 hours, and ends at 6 hours even with the gateway still down", async () => {
      const under = await outage(6 * HOUR - 10_000);
      expect(under.joins).toEqual(["channel-1"]);
      expect(under.onLost).not.toHaveBeenCalled();
      under.stop();
      under.connection.destroy();

      let up = true;
      const { connection, joins } = connect({ adapterUp: () => up, readyOnJoin: () => true });
      const { onLost } = supervise(connection, { gatewayUp: () => up, timings: undefined });
      up = false;
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(6 * HOUR - 1_000);
      expect(onLost).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(onLost).toHaveBeenCalledExactlyOnceWith(TOO_LONG);
      up = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(joins).toEqual([]);
    });

    it("ends rather than record when a rejoin lands past 6 hours", async () => {
      const { connection } = connect();
      const { onLost, mayRecord } = supervise(connection, { timings: undefined });
      disconnect(connection);
      const later = performance.now() + 6 * HOUR;
      const clock = vi.spyOn(performance, "now").mockReturnValue(later);
      becomeReady(connection);
      clock.mockRestore();
      expect(onLost).toHaveBeenCalledExactlyOnceWith(TOO_LONG);
      expect(mayRecord()).toBe(false);
    });

    it("counts the time the computer slept towards the 6 hours", async () => {
      const { connection } = connect();
      const { onLost, mayRecord } = supervise(connection, { timings: undefined });
      disconnect(connection);
      sleepFor(8 * HOUR);
      becomeReady(connection);
      expect(onLost).toHaveBeenCalledExactlyOnceWith(TOO_LONG);
      expect(mayRecord()).toBe(false);
    });

    it("checks who is there after a drop that the computer slept through", async () => {
      const { connection } = connect();
      const voice = supervise(connection, { company: () => "empty", timings: undefined });
      disconnect(connection);
      sleepFor(3 * 60_000);
      becomeReady(connection);
      expect(voice.onUnconfirmed).toHaveBeenCalledTimes(1);
      expect(voice.mayRecord()).toBe(false);
      expect(voice.onLost).not.toHaveBeenCalled();
    });

    it("counts the time away before a restart towards the 6 hours", async () => {
      const { connection } = connect();
      const awaySince = new Date(Date.now() - 6 * HOUR + 60_000);
      const { onLost } = supervise(connection, {
        restart: { ...restarted(), awaySince },
        company: () => "empty",
        gatewayUp: () => false,
        timings: undefined,
      });
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(onLost).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onLost).toHaveBeenCalledExactlyOnceWith(TOO_LONG);
    });

    it("goes on after a drop of seconds with the clock set forward meanwhile", async () => {
      const { connection } = connect();
      const voice = supervise(connection, { company: () => "strangers", timings: undefined });
      disconnect(connection);
      vi.setSystemTime(Date.now() + 24 * HOUR);
      becomeReady(connection);
      expect(voice.onUnconfirmed).not.toHaveBeenCalled();
      expect(voice.mayRecord()).toBe(true);
    });

    it.each([
      ["back", -HOUR],
      ["forward", 24 * HOUR],
    ])(
      "checks who is there, and nothing else, with the clock set %s meanwhile",
      async (_way, ms) => {
        for (const who of ["strangers", "known"] as const) {
          let up = true;
          const { connection, joins } = connect({ adapterUp: () => up, readyOnJoin: () => true });
          const voice = supervise(connection, {
            gatewayUp: () => up,
            company: () => who,
            timings: undefined,
          });
          up = false;
          disconnect(connection);
          vi.setSystemTime(Date.now() + ms);
          await vi.advanceTimersByTimeAsync(3 * 60_000);
          expect(voice.onLost).not.toHaveBeenCalled();
          up = true;
          await vi.advanceTimersByTimeAsync(3_000);
          expect(voice.onUnconfirmed).toHaveBeenCalledTimes(1);
          expect(joins).toEqual(who === "known" ? ["channel-1"] : []);
          expect(vi.mocked(voice.onLost).mock.calls).toEqual(who === "known" ? [] : [[STRANGERS]]);
          voice.stop();
          if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
        }
      },
    );

    it("goes on trying to rejoin with the clock set back during a wait", async () => {
      let answers = false;
      const { connection } = connect({ adapterUp: () => answers, readyOnJoin: () => true });
      supervise(connection, { timings: undefined });
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(60_000);
      vi.setSystemTime(Date.now() - 24 * HOUR);
      answers = true;
      await vi.advanceTimersByTimeAsync(40_000);
      expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
    });

    it.each([
      ["back", -HOUR],
      ["forward", HOUR],
    ])("checks after a new gateway session with the clock set %s since", async (_way, ms) => {
      const { connection } = connect({ readyOnJoin: () => true });
      const { onLost, voiceReplaced } = supervise(connection, {
        company: () => "strangers",
        timings: undefined,
      });
      voiceReplaced("channel-1");
      vi.setSystemTime(Date.now() + ms);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onLost).not.toHaveBeenCalled();
      disconnect(connection);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onLost).toHaveBeenCalledExactlyOnceWith(STRANGERS);
    });

    it("keeps recording and tries again when its return can't be posted", async () => {
      let postable = false;
      const notify = vi.fn(async () => {
        if (!postable) throw new Error("no permission");
      });
      const { mayRecord } = await outage(HOUR, { notify });
      expect(mayRecord()).toBe(true);
      expect(notify).toHaveBeenLastCalledWith(VOICE_REJOINED_MESSAGE);
      postable = true;
      notify.mockClear();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(notify).toHaveBeenCalledExactlyOnceWith(VOICE_REJOINED_MESSAGE);
    });
  });

  it("does not rejoin for a session closed while it was away", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { connection, joins } = connect({ readyOnJoin: () => true });
    const { onClosed, onLost } = supervise(connection, { stillOpen: async () => false });

    disconnect(connection);
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledTimes(1));
    await sleep(50);
    expect(joins).toEqual([]);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onLost).not.toHaveBeenCalled();
  });

  it.each([
    ["fails", () => Promise.reject(new Error("database down"))],
    ["hangs", () => new Promise<boolean>(() => {})],
  ])("rejoins when checking the session %s", async (_how, stillOpen) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection, joins } = connect({ readyOnJoin: () => true });
    supervise(connection, { stillOpen });

    disconnect(connection);
    await vi.waitFor(() => expect(connection.state.status).toBe(VoiceConnectionStatus.Ready));
    expect(joins).toEqual(["channel-1"]);
  });

  it("rejoins the channel it was moved to", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { connection, joins } = connect({ readyOnJoin: () => true });
    supervise(connection, { rejoinable: () => ({ channelId: "channel-2" }) });

    disconnect(connection);
    await vi.waitFor(() => expect(joins).toEqual(["channel-2"]));
  });

  it("ends when it may no longer join", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection, joins } = connect({ readyOnJoin: () => true });
    const { onLost } = supervise(connection, { rejoinable: () => ({ lost: DENIED_REASON }) });

    disconnect(connection);
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledExactlyOnceWith(DENIED_REASON));
    expect(joins).toEqual([]);
  });

  it("ends when someone removes the bot while it is rejoining, even if that rejoin then lands", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection, joins, voiceState } = connect();
    const { onLost, notify } = supervise(connection, {
      timings: { ...timings, readyTimeoutMs: 500 },
    });

    disconnect(connection);
    await vi.waitFor(() => expect(joins).toHaveLength(1));
    // The removal is heard first, then the join that was already on its way.
    voiceState(null);
    voiceState("channel-1");
    becomeReady(connection);
    await sleep(50);

    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledWith("Libby was disconnected from the voice channel");
    expect(joins).toHaveLength(1);
    expect(notify).not.toHaveBeenCalledWith(VOICE_REJOINED_MESSAGE);
  });

  it("ends when it was removed while the gateway was down", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let up = false;
    const { connection, joins, voiceState } = connect({ readyOnJoin: () => true });
    const { onLost } = supervise(connection, { gatewayUp: () => up });

    disconnect(connection);
    await sleep(60);
    expect(onLost).not.toHaveBeenCalled();
    // Discord replays the removal before the gateway counts as up.
    voiceState(null);
    up = true;
    await sleep(50);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(joins).toEqual([]);
  });

  it("does not take the leave of an earlier recording for a removal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let gateway: Parameters<DiscordGatewayAdapterCreator>[0] | undefined;
    const connection = joinRecordingVoiceChannel(
      {
        channelId: "channel-1",
        guildId,
        adapterCreator: (methods) => {
          gateway = methods;
          return { sendPayload: () => true, destroy: () => {} };
        },
      },
      "session-2",
    );
    const { onLost, stop } = supervise(connection);
    gateway!.onVoiceStateUpdate({ guild_id: guildId, channel_id: null } as any);
    await sleep(80);
    expect(onLost).not.toHaveBeenCalled();
    stop();
  });

  describe("not sure whether the bot was removed", () => {
    // The recording before had just asked to join, and this one took over.
    const unsure = (options: Partial<VoiceConnectionSupervisor> = {}) => {
      connect().connection.rejoin();
      getVoiceConnection(guildId)!.destroy();
      const one = connect();
      const voice = supervise(one.connection, options);
      one.voiceState(null);
      expect(voice.mayRecord()).toBe(false);
      expect(voice.onUnconfirmed).toHaveBeenCalledOnce();
      return { ...one, ...voice };
    };
    beforeEach(() => {
      for (const method of ["log", "warn", "error"] as const) {
        vi.spyOn(console, method).mockImplementation(() => {});
      }
    });

    it("doesn't say that it records again until it is", async () => {
      const { connection, voiceState, notify, mayRecord, onLost } = unsure();
      disconnect(connection);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(VOICE_LOST_WARNING));
      becomeReady(connection);
      await sleep(50);
      expect(notify).toHaveBeenCalledOnce();
      voiceState("channel-1");
      expect(mayRecord()).toBe(true);
      await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith(VOICE_REJOINED_MESSAGE));
      expect(onLost).not.toHaveBeenCalled();
    });

    describe("for a while", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it("takes it for a removal once no answer came, but not while the gateway is down", () => {
        let up = false;
        const { onLost } = unsure({ gatewayUp: () => up });
        vi.advanceTimersByTime(20_000);
        expect(onLost).not.toHaveBeenCalled();
        up = true;
        vi.advanceTimersByTime(6_000);
        expect(onLost).toHaveBeenCalledExactlyOnceWith(REMOVED_REASON);
      });

      it("takes it for a removal after five seconds with the gateway up", () => {
        const { onLost } = unsure();
        vi.advanceTimersByTime(4_999);
        expect(onLost).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(onLost).toHaveBeenCalledExactlyOnceWith(REMOVED_REASON);
      });

      it.each([300, 999, 4_700])(
        "gives Discord all of the time after a gateway that was down for %i ms",
        (downMs) => {
          let up = false;
          const { onLost, voiceState, mayRecord } = unsure({ gatewayUp: () => up });
          vi.advanceTimersByTime(1_000 + downMs);
          up = true;
          vi.advanceTimersByTime(5_000);
          expect(onLost).not.toHaveBeenCalled();
          voiceState("channel-1");
          expect(mayRecord()).toBe(true);
          vi.advanceTimersByTime(20_000);
          expect(onLost).not.toHaveBeenCalled();
        },
      );

      it("goes on when a new gateway session has it in the channel", () => {
        let up = false;
        const { onLost, onResumed, voiceReplaced, mayRecord } = unsure({ gatewayUp: () => up });
        vi.advanceTimersByTime(20_000);
        up = true;
        voiceReplaced("channel-1");
        expect(mayRecord()).toBe(true);
        // So that those already talking are recorded too.
        expect(onResumed).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(20_000);
        expect(onLost).not.toHaveBeenCalled();
      });

      it("doesn't wait any longer once the connection is gone", () => {
        const { connection, stop } = unsure();
        stop();
        const waiting = vi.getTimerCount();
        connection.destroy();
        expect(vi.getTimerCount()).toBe(waiting - 1);
      });
    });
  });

  it("does not rejoin a channel someone disconnected it from", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection, joins, voiceState } = connect({ readyOnJoin: () => true });
    const notify = vi.fn();
    const onLost = vi.fn();
    supervise(connection, { notify, onLost });

    voiceState(null);
    disconnect(connection);
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));

    expect(onLost).toHaveBeenCalledWith("Libby was disconnected from the voice channel");
    expect(joins).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("rejoins when a reconnect the library started stalls", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    let answering = false;
    const { connection, joins } = connect({ readyOnJoin: () => answering });
    supervise(connection, { notify: vi.fn(), onLost: vi.fn() });
    answering = true;

    // A resumable networking close: the library re-signals, but no voice
    // server update ever arrives.
    setState(connection, { status: VoiceConnectionStatus.Signalling });
    await vi.waitFor(() => expect(joins).toEqual(["channel-1"]));
    await vi.waitFor(() => expect(connection.state.status).toBe(VoiceConnectionStatus.Ready));
  });

  it("reports the connection lost when it is destroyed by something else", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection } = connect();
    const onLost = vi.fn();
    supervise(connection, { notify: vi.fn(), onLost });

    connection.destroy();
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledWith("Libby lost the connection to the voice channel");
  });

  it("stays quiet once stopped", async () => {
    const { connection } = connect();
    const onLost = vi.fn();
    const { stop } = supervise(connection, { notify: vi.fn(), onLost });

    stop();
    disconnect(connection);
    connection.destroy();
    await sleep(50);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("recovers a connection that was already disconnected when supervision started", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { connection, joins } = connect({ readyOnJoin: () => true });
    disconnect(connection);
    supervise(connection, { notify: vi.fn(), onLost: vi.fn() });

    await vi.waitFor(() => expect(connection.state.status).toBe(VoiceConnectionStatus.Ready));
    expect(joins).toEqual(["channel-1"]);
  });

  it("replaces the previous supervisor when the guild's connection is reused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection } = connect();
    const first = vi.fn();
    const second = vi.fn();
    supervise(connection, { notify: vi.fn(), onLost: first });
    supervise(connection, { notify: vi.fn(), onLost: second });

    connection.destroy();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("whether anything is being recorded", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says since when it is away, once, until it records again", async () => {
    let answers = false;
    const { connection } = connect({ readyOnJoin: () => answers });
    const { awaySince, onAway } = supervise(connection, { timings: undefined });
    expect(awaySince()).toBeNull();
    const lostAt = new Date();
    disconnect(connection);
    await vi.advanceTimersByTimeAsync(1_000);
    // The library may still mend it.
    expect(awaySince()).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(awaySince()).toEqual(lostAt);
    expect(onAway).toHaveBeenCalledOnce();
    answers = true;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(awaySince()).toBeNull();
    expect(onAway).toHaveBeenCalledOnce();
  });

  it("is not recording after a restart until someone from the session is there", async () => {
    let who: Company = "empty";
    const { connection } = connect();
    const restart = restarted();
    const { awaySince, onAway, mayRecord } = supervise(connection, {
      company: () => who,
      restart,
      timings: undefined,
    });
    expect(awaySince()).toEqual(restart.awaySince);
    setState(connection, { status: VoiceConnectionStatus.Signalling });
    becomeReady(connection);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onAway).toHaveBeenCalledOnce();
    who = "known";
    expect(mayRecord()).toBe(true);
    expect(awaySince()).toBeNull();
  });
});

describe("voice status messages", () => {
  it("speak as Libby and say what players can do", () => {
    expect(VOICE_LOST_WARNING).toBe(
      "⚠️ Libby lost the connection to the voice channel and is trying to rejoin. Nothing is being recorded until Libby is back.",
    );
    expect(voiceRejoinedMessage(false)).toBe(
      "Libby lost the connection to the voice channel, but is back and recording again. Nothing was recorded while Libby was away. To end the recording, use `/stop` or disconnect Libby from the channel.",
    );
    expect(voiceRejoinedMessage(true)).toBe(
      "Libby lost the connection to the voice channel, but is back and recording again. Nothing was recorded while Libby was away. To end the recording, use `/stop` or disconnect Libby from the channel. If someone already did that while Libby was away, Libby didn't see it, so please do it again.",
    );
    expect(restartedMessage("The Sunken Library")).toBe(
      "Libby lost the connection to the voice channel, but is back and recording **The Sunken Library** again. Nothing was recorded while Libby was away. To end the recording, use `/stop` or disconnect Libby from the channel. If someone already did that while Libby was away, Libby didn't see it, so please do it again.",
    );
    expect(restartedMessage("**Loud** Heroes")).toContain("**\\*\\*Loud\\*\\* Heroes** again");
    expect(voiceLostNotice("Libby lost the connection to the voice channel")).toBe(
      "⚠️ Libby lost the connection to the voice channel, so the recording has ended. Use `/start` to record again.",
    );
    expect(voiceLostNotice(TOO_LONG)).toBe(
      "⚠️ Libby lost the connection to the voice channel for more than 6 hours, so the recording has ended. Use `/start` to record again.",
    );
    expect(voiceLostNotice(STRANGERS)).toBe(
      "⚠️ Libby lost the connection to the voice channel. Nobody from this session was there when Libby got back, so the recording has ended. Use `/start` to record again.",
    );
    expect(voiceLostNotice(DENIED_REASON)).toBe(
      "⚠️ Libby is no longer allowed to join the voice channel, so the recording has ended. To record again, give Libby permission to view and join the channel, then use `/start`.",
    );
    // Disconnecting Libby is a deliberate stop, so no nudge to start again.
    expect(voiceLostNotice(REMOVED_REASON)).toBe(
      "⚠️ Libby was disconnected from the voice channel, so the recording has ended.",
    );
  });
});

describe("a voice connection nobody was recorded on yet", () => {
  const joining = (options: Partial<VoiceConnectionSupervisor> = {}) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = connect({ readyOnJoin: () => false });
    disconnect(fake.connection);
    const onJoined = vi.fn();
    return { ...fake, onJoined, ...supervise(fake.connection, { onJoined, ...options }) };
  };

  it("says so once when it is Ready from the start", async () => {
    const { connection } = connect();
    const onJoined = vi.fn();
    supervise(connection, { onJoined });
    await sleep(0);
    expect(onJoined).toHaveBeenCalledOnce();
    setState(connection, { status: VoiceConnectionStatus.Connecting });
    becomeReady(connection);
    await sleep(5);
    expect(onJoined).toHaveBeenCalledOnce();
  });

  it("keeps trying without a warning, and then says so once, not that she is back", async () => {
    const { connection, joins, notify, onJoined, onLost, mayRecord } = joining();
    await vi.waitFor(() => expect(joins.length).toBeGreaterThan(3));
    expect(onJoined).not.toHaveBeenCalled();
    becomeReady(connection);
    await vi.waitFor(() => expect(onJoined).toHaveBeenCalledOnce());
    expect(mayRecord()).toBe(true);
    await sleep(50);
    expect(notify).not.toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();
  });

  it("takes nobody for a stranger, however long it took", async () => {
    const { connection, onJoined, onLost } = joining({
      company: () => "strangers",
      timings: { ...timings, longOutageMs: 20 },
    });
    await sleep(50);
    becomeReady(connection);
    await vi.waitFor(() => expect(onJoined).toHaveBeenCalledOnce());
    expect(onLost).not.toHaveBeenCalled();
  });

  it.each(["from the start", "later"])(
    "waits for the session's people first when all have left, Ready %s",
    async (when) => {
      let who: "empty" | "known" = "empty";
      const company = () => who;
      const onJoined = vi.fn();
      const { connection } = connect({ readyOnJoin: () => false });
      if (when === "later") disconnect(connection);
      const { awaitPeople, mayRecord } = supervise(connection, {
        onJoined,
        company,
        waitsForPeople: () => true,
      });
      // Nobody was being recorded yet.
      expect(awaitPeople()).toBe(false);
      await sleep(5);
      if (when === "later") becomeReady(connection);
      await sleep(30);
      expect(onJoined).not.toHaveBeenCalled();
      expect(mayRecord()).toBe(false);
      who = "known";
      await vi.waitFor(() => expect(onJoined).toHaveBeenCalledOnce());
      expect(mayRecord()).toBe(true);
    },
  );

  it("has missed nothing before that, so a later return says nothing of it", async () => {
    const { connection, notify, onJoined, voiceReplaced } = joining();
    voiceReplaced(null);
    becomeReady(connection);
    await vi.waitFor(() => expect(onJoined).toHaveBeenCalledOnce());
    // Until a while after a new gateway session, a drop is about that one.
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + 3 * 60_000);
    disconnect(connection);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(VOICE_LOST_WARNING));
    becomeReady(connection);
    await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith(VOICE_REJOINED_MESSAGE));
  });

  it("warns as usual when the connection drops after that", async () => {
    const { connection, notify, onJoined } = joining();
    becomeReady(connection);
    await vi.waitFor(() => expect(onJoined).toHaveBeenCalledOnce());
    disconnect(connection);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(VOICE_LOST_WARNING));
    expect(onJoined).toHaveBeenCalledOnce();
  });

  it("gives up when she isn't allowed in, and never says that she was", async () => {
    const { onJoined, onLost } = joining({ rejoinable: () => ({ lost: DENIED_REASON }) });
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledExactlyOnceWith(DENIED_REASON));
    expect(onJoined).not.toHaveBeenCalled();
  });
});

describe("connecting again for a connection that brings no audio", () => {
  const start = (options: Partial<VoiceConnectionSupervisor> = {}) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fake = connect();
    return { ...fake, ...supervise(fake.connection, options) };
  };

  it.each([
    ["no answer", () => {}],
    ["only a voice state", (voiceState: (channelId: string) => void) => voiceState("channel-1")],
  ])("keeps the connection when it gets %s, as it may work", async (_what, answer) => {
    const all = start();
    const { connection, joins, notify, onLost, onUnconfirmed, reconnect, voiceState } = all;
    const { networking } = connection.state as { networking?: unknown };
    const states: string[] = [];
    connection.on("stateChange", (_old, { status }) => states.push(status));
    expect(reconnect()).toBe(true);
    answer(voiceState);
    await sleep(100);
    expect(joins).toEqual(["channel-1"]);
    expect(states).toEqual([]);
    expect((connection.state as { networking?: unknown }).networking).toBe(networking);
    expect(all.isRecording()).toBe(true);
    expect(all.mayRecord()).toBe(true);
    for (const handler of [notify, onLost, onUnconfirmed]) expect(handler).not.toHaveBeenCalled();
  });

  it("takes a new voice server, and tells nobody", async () => {
    const all = start();
    const { connection, joins, notify, onLost, onUnconfirmed, voiceState, voiceServer } = all;
    all.reconnect();
    voiceState("channel-1");
    voiceServer();
    expect(connection.state.status).toBe(VoiceConnectionStatus.Connecting);
    expect(all.isRecording()).toBe(false);
    becomeReady(connection);
    await sleep(50);
    expect(all.isRecording()).toBe(true);
    // It never leaves, which would look like a removal.
    expect(joins).toEqual(["channel-1"]);
    for (const handler of [notify, onLost, onUnconfirmed]) expect(handler).not.toHaveBeenCalled();
  });

  it("is a lost connection like any other when she doesn't get to the new server", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection, notify, reconnect, voiceServer } = start();
    reconnect();
    voiceServer();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(VOICE_LOST_WARNING));
    becomeReady(connection);
    await vi.waitFor(() =>
      expect(vi.mocked(notify).mock.calls).toEqual([
        [VOICE_LOST_WARNING],
        [VOICE_REJOINED_MESSAGE],
      ]),
    );
  });

  it("doesn't ask when she may not join any more, but has people told", async () => {
    const { connection, joins, onLost, reconnect } = start({
      rejoinable: () => ({ lost: DENIED_REASON }),
    });
    // Asking counts as done, so that the message comes.
    expect(reconnect()).toBe(true);
    await sleep(20);
    expect(joins).toEqual([]);
    expect(onLost).not.toHaveBeenCalled();
    expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
  });

  it("asks once, and takes only the leave of a real removal for one", async () => {
    const { joins, voiceState, onLost, reconnect } = start();
    reconnect();
    voiceState("channel-1");
    await sleep(50);
    expect(joins).toEqual(["channel-1"]);
    expect(onLost).not.toHaveBeenCalled();
    voiceState(null);
    expect(onLost).toHaveBeenCalledExactlyOnceWith(REMOVED_REASON);
  });

  it("leaves a wait for people alone, and never ends it by looking", async () => {
    const { connection, joins, awaitPeople, isRecording, onResumed, reconnect } = start();
    awaitPeople();
    expect(isRecording()).toBe(false);
    expect(reconnect()).toBe(false);
    await sleep(20);
    expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
    expect(joins).toEqual([]);
    expect(onResumed).not.toHaveBeenCalled();
  });

  it("isn't done before she could record anyone", () => {
    const { joins, isRecording, reconnect } = start({ onJoined: vi.fn() });
    expect(isRecording()).toBe(false);
    expect(reconnect()).toBe(false);
    expect(joins).toEqual([]);
  });

  it("isn't done right after a new gateway session, when a drop would have to be checked", () => {
    const { connection, isRecording, voiceReplaced, reconnect } = start();
    voiceReplaced("channel-1");
    expect(isRecording()).toBe(true);
    expect(reconnect()).toBe(false);
    expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
  });

  it("does nothing once the session has ended, or without Discord", async () => {
    let up = false;
    const { connection, joins, stop, reconnect } = start({ gatewayUp: () => up });
    reconnect();
    up = true;
    stop();
    reconnect();
    await sleep(20);
    expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
    expect(joins).toEqual([]);
  });
});
