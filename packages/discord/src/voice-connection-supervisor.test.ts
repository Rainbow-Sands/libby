import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getVoiceConnection,
  joinVoiceChannel,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
  type DiscordGatewayAdapterCreator,
} from "@discordjs/voice";
import {
  superviseVoiceConnection,
  VOICE_LOST_WARNING,
  VOICE_REJOINED_MESSAGE,
  voiceLostNotice,
  type RecordingVoiceConnection,
} from "./voice-connection.ts";

const guildId = "guild-1";
const timings = {
  reconnectGraceMs: 20,
  readyTimeoutMs: 20,
  maxRejoinAttempts: 3,
  rejoinBackoffMs: 1,
  maxRejoinBackoffMs: 2,
};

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
}: { adapterUp?: () => boolean; readyOnJoin?: () => boolean } = {}) {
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
        if (channelId && readyOnJoin()) setTimeout(() => connection && becomeReady(connection), 1);
        return true;
      },
      destroy: () => {},
    };
  };
  connection = joinVoiceChannel({ channelId: "channel-1", guildId, adapterCreator });
  becomeReady(connection);
  joins.length = 0;
  // The bot's own voice state, as Discord sends it on a move or a kick.
  const voiceState = (channelId: string | null) =>
    gateway!.onVoiceStateUpdate({ guild_id: guildId, channel_id: channelId } as any);
  return { connection, joins, voiceState };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    superviseVoiceConnection(connection, "test", { notify, onLost, timings });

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
    superviseVoiceConnection(connection, "test", { notify, onLost, timings });

    disconnect(connection);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));

    expect(connection.state.status).toBe(VoiceConnectionStatus.Ready);
    expect(joins).toEqual(["channel-1"]);
    expect(notify.mock.calls).toEqual([[VOICE_LOST_WARNING], [VOICE_REJOINED_MESSAGE]]);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("keeps rejoining while the gateway adapter is unavailable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    // The first join payload is the initial join; the first rejoin fails.
    let payloads = 0;
    const { connection, joins } = connect({
      adapterUp: () => ++payloads !== 2,
      readyOnJoin: () => true,
    });
    const onLost = vi.fn();
    superviseVoiceConnection(connection, "test", { notify: vi.fn(), onLost, timings });

    disconnect(connection);
    await vi.waitFor(() => expect(connection.state.status).toBe(VoiceConnectionStatus.Ready));
    expect(joins).toEqual(["channel-1"]);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("reports the connection lost once rejoining keeps failing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection, joins } = connect();
    const notify = vi.fn();
    const onLost = vi.fn();
    superviseVoiceConnection(connection, "test", { notify, onLost, timings });

    disconnect(connection);
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));

    expect(joins).toEqual(["channel-1", "channel-1", "channel-1"]);
    expect(notify).toHaveBeenCalledWith(VOICE_LOST_WARNING);
    expect(onLost).toHaveBeenCalledWith(
      "Libby lost the connection to the voice channel and couldn't rejoin after 3 attempts",
    );
    // Supervision has stopped: a later disconnect does nothing.
    disconnect(connection);
    await sleep(100);
    expect(onLost).toHaveBeenCalledTimes(1);
  });

  it("does not rejoin a channel someone disconnected it from", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection, joins, voiceState } = connect({ readyOnJoin: () => true });
    const notify = vi.fn();
    const onLost = vi.fn();
    superviseVoiceConnection(connection, "test", { notify, onLost, timings });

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
    superviseVoiceConnection(connection, "test", { notify: vi.fn(), onLost: vi.fn(), timings });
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
    superviseVoiceConnection(connection, "test", { notify: vi.fn(), onLost, timings });

    connection.destroy();
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledWith("Libby lost the connection to the voice channel");
  });

  it("stays quiet once stopped", async () => {
    const { connection } = connect();
    const onLost = vi.fn();
    const stop = superviseVoiceConnection(connection, "test", { notify: vi.fn(), onLost, timings });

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
    superviseVoiceConnection(connection, "test", { notify: vi.fn(), onLost: vi.fn(), timings });

    await vi.waitFor(() => expect(connection.state.status).toBe(VoiceConnectionStatus.Ready));
    expect(joins).toEqual(["channel-1"]);
  });

  it("replaces the previous supervisor when the guild's connection is reused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { connection } = connect();
    const first = vi.fn();
    const second = vi.fn();
    superviseVoiceConnection(connection, "first", { notify: vi.fn(), onLost: first, timings });
    superviseVoiceConnection(connection, "second", { notify: vi.fn(), onLost: second, timings });

    connection.destroy();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("voice status messages", () => {
  it("speak as Libby and say what players can do", () => {
    expect(VOICE_LOST_WARNING).toBe(
      "⚠️ Libby lost the connection to the voice channel and is trying to rejoin. Nothing is being recorded until Libby is back.",
    );
    expect(VOICE_REJOINED_MESSAGE).toBe("Libby is back in the voice channel and recording again.");
    expect(voiceLostNotice("Libby lost the connection to the voice channel")).toBe(
      "⚠️ Libby lost the connection to the voice channel, so the recording has ended. Libby will still process what was recorded. Use `/start` to record again.",
    );
    // Disconnecting Libby is a deliberate stop, so no nudge to start again.
    expect(voiceLostNotice("Libby was disconnected from the voice channel")).toBe(
      "⚠️ Libby was disconnected from the voice channel, so the recording has ended. Libby will still process what was recorded.",
    );
  });
});
