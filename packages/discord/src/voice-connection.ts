import {
  entersState,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type JoinVoiceChannelOptions,
  type CreateVoiceConnectionOptions,
} from "@discordjs/voice";

export type RecordingVoiceConnection = ReturnType<typeof joinVoiceChannel>;

// joinVoiceChannel returns the guild's existing connection if one was never
// destroyed, so replace this module's listener rather than stacking another.
const errorListeners = new WeakMap<RecordingVoiceConnection, (error: Error) => void>();

/**
 * Joins a voice channel for a recording session.
 *
 * `VoiceConnection` re-emits networking and DAVE failures as `error`, and an
 * `error` event with no listener throws, which would take down the whole bot
 * (every guild) over one voice hiccup. Log it with the session ids instead.
 */
export function joinRecordingVoiceChannel(
  options: JoinVoiceChannelOptions & CreateVoiceConnectionOptions,
  sessionId: string,
): RecordingVoiceConnection {
  const connection = joinVoiceChannel(options);
  const previous = errorListeners.get(connection);
  if (previous) connection.off("error", previous);
  const listener = (error: Error) => {
    console.error(`[session] voice connection error — ${options.guildId}:${sessionId}:`, error);
  };
  errorListeners.set(connection, listener);
  connection.on("error", listener);
  return connection;
}

export interface VoiceConnectionTimings {
  // How long to give @discordjs/voice to start reconnecting on its own (it
  // does after a channel move or a resumable networking close).
  reconnectGraceMs: number;
  // How long a reconnect or rejoin may take to reach Ready.
  readyTimeoutMs: number;
  maxRejoinAttempts: number;
  // Wait before the next rejoin: doubles per attempt, up to the maximum.
  rejoinBackoffMs: number;
  maxRejoinBackoffMs: number;
}

export const DEFAULT_VOICE_CONNECTION_TIMINGS: VoiceConnectionTimings = {
  reconnectGraceMs: 5_000,
  readyTimeoutMs: 15_000,
  maxRejoinAttempts: 5,
  rejoinBackoffMs: 1_000,
  maxRejoinBackoffMs: 15_000,
};

export interface VoiceConnectionSupervisor {
  // Tells the players that recording has paused or resumed. Failures are logged.
  notify: (message: string) => Promise<void> | void;
  // Called at most once, when the connection is gone for good: the bot was
  // removed from the channel, rejoining failed, or the connection was
  // destroyed by something other than us. `reason` is a sentence for players.
  onLost: (reason: string) => void;
  timings?: Partial<VoiceConnectionTimings>;
}

export const VOICE_LOST_WARNING =
  "⚠️ Libby lost the connection to the voice channel and is trying to rejoin. Nothing is being recorded until Libby is back.";
export const VOICE_REJOINED_MESSAGE = "Libby is back in the voice channel and recording again.";

const REMOVED_REASON = "Libby was disconnected from the voice channel";
const CLOSED_REASON = "Libby lost the connection to the voice channel";

// The notice posted once the connection is gone for good and the recording
// has ended; `reason` is what onLost was given. Disconnecting Libby is a way
// to stop recording, so only a lost connection suggests starting again.
export function voiceLostNotice(reason: string): string {
  const next = reason === REMOVED_REASON ? "" : " Use `/start` to record again.";
  return `⚠️ ${reason}, so the recording has ended. Libby will still process what was recorded.${next}`;
}

const supervisors = new WeakMap<RecordingVoiceConnection, () => void>();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Keeps a recording's voice connection alive.
 *
 * @discordjs/voice leaves a connection Disconnected forever when the bot is
 * kicked, the voice session is invalidated (close 4014), or the gateway
 * adapter is unavailable during a reconnect, and a reconnect it starts itself
 * can stall in Signalling. When the connection leaves Ready this waits briefly
 * for the library to recover by itself, then rejoins with bounded backoff,
 * and finally reports the connection lost so the session can end cleanly.
 *
 * A bot that someone disconnected from the channel (its own voice state has
 * no channel) is not brought back: that is how people stop a recording
 * without /stop, so it is reported lost instead. A Destroyed connection is
 * reported lost straight away.
 *
 * Returns a function that stops supervising; call it before destroying the
 * connection yourself.
 */
export function superviseVoiceConnection(
  connection: RecordingVoiceConnection,
  label: string,
  { notify, onLost, timings }: VoiceConnectionSupervisor,
): () => void {
  supervisors.get(connection)?.();
  const t = { ...DEFAULT_VOICE_CONNECTION_TIMINGS, ...timings };
  let stopped = false;
  let recovering = false;

  const tell = (message: string) => {
    void Promise.resolve()
      .then(() => notify(message))
      .catch((error: unknown) => {
        console.error(`[session] could not post voice status — ${label}:`, error);
      });
  };

  const reachesWithin = async (status: VoiceConnectionStatus, ms: number) => {
    try {
      await entersState(connection, status, ms);
      return true;
    } catch {
      return false;
    }
  };

  const isDestroyed = () => connection.state.status === VoiceConnectionStatus.Destroyed;
  // Discord sends the bot's voice state with no channel when it is kicked or
  // its channel is deleted, but not when the gateway session drops. The
  // connection keeps the last one it received (typed private).
  const wasRemoved = () =>
    (Reflect.get(connection, "packets") as { state?: { channel_id: string | null } } | undefined)
      ?.state?.channel_id === null;

  const giveUp = (reason: string) => {
    if (stopped) return;
    stop();
    console.error(`[session] voice connection lost — ${label}: ${reason}`);
    onLost(reason);
  };

  const recover = async () => {
    if (recovering || stopped) return;
    recovering = true;
    try {
      const reconnecting =
        connection.state.status !== VoiceConnectionStatus.Disconnected ||
        (await Promise.race([
          reachesWithin(VoiceConnectionStatus.Signalling, t.reconnectGraceMs),
          reachesWithin(VoiceConnectionStatus.Connecting, t.reconnectGraceMs),
        ]));
      if (reconnecting && (await reachesWithin(VoiceConnectionStatus.Ready, t.readyTimeoutMs))) {
        return;
      }
      if (stopped || isDestroyed()) return;
      if (wasRemoved()) {
        giveUp(REMOVED_REASON);
        return;
      }

      console.warn(`[session] voice connection disconnected, rejoining — ${label}`);
      tell(VOICE_LOST_WARNING);
      for (let attempt = 1; attempt <= t.maxRejoinAttempts; attempt++) {
        if (wasRemoved()) {
          giveUp(REMOVED_REASON);
          return;
        }
        const sent = connection.rejoin();
        if (sent && (await reachesWithin(VoiceConnectionStatus.Ready, t.readyTimeoutMs))) {
          if (stopped) return;
          console.log(`[session] voice connection rejoined — ${label}`);
          tell(VOICE_REJOINED_MESSAGE);
          return;
        }
        if (stopped || isDestroyed()) return;
        if (attempt < t.maxRejoinAttempts) {
          await sleep(Math.min(t.rejoinBackoffMs * 2 ** (attempt - 1), t.maxRejoinBackoffMs));
          if (stopped || isDestroyed()) return;
        }
      }
      giveUp(`${CLOSED_REASON} and couldn't rejoin after ${t.maxRejoinAttempts} attempts`);
    } finally {
      recovering = false;
    }
  };

  const onNotReady = () => {
    void recover().catch((error: unknown) => {
      console.error(`[session] voice reconnect failed — ${label}:`, error);
    });
  };
  const onDestroyed = () => giveUp(CLOSED_REASON);
  const notReadyStatuses = [
    VoiceConnectionStatus.Disconnected,
    VoiceConnectionStatus.Signalling,
    VoiceConnectionStatus.Connecting,
  ] as const;

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const status of notReadyStatuses) connection.off(status, onNotReady);
    connection.off(VoiceConnectionStatus.Destroyed, onDestroyed);
    if (supervisors.get(connection) === stop) supervisors.delete(connection);
  }

  supervisors.set(connection, stop);
  for (const status of notReadyStatuses) connection.on(status, onNotReady);
  connection.on(VoiceConnectionStatus.Destroyed, onDestroyed);

  // The connection may still be joining, or joinVoiceChannel may have handed
  // back one that is already down. Checked after the caller has the stop
  // function, so onLost can use it.
  queueMicrotask(() => {
    if (stopped) return;
    if (isDestroyed()) onDestroyed();
    else if (connection.state.status !== VoiceConnectionStatus.Ready) onNotReady();
  });

  return stop;
}
