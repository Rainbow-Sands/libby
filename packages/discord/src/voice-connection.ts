import {
  joinVoiceChannel,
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
