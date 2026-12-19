import {
  joinVoiceChannel,
  type JoinVoiceChannelOptions,
  type CreateVoiceConnectionOptions,
} from "@discordjs/voice";

export type RecordingVoiceConnection = ReturnType<typeof joinVoiceChannel>;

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
  connection.on("error", (error) => {
    console.error(`[session] voice connection error — ${options.guildId}:${sessionId}:`, error);
  });
  return connection;
}
