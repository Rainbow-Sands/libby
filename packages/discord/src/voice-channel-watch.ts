import { Events, type Client, type Guild, type VoiceState } from "discord.js";

export interface VoiceChannelWatch {
  // The voice channel the bot is recording in right now.
  readonly channelId: string;
  stop: () => void;
}

/**
 * Calls `onEmpty` when the last human leaves the channel the bot is recording
 * in. The bot can be moved to another channel, and its voice connection
 * follows the move, so the watched channel follows the bot's own voice state.
 * A bot voice state without a channel (kicked or disconnected) is left to the
 * connection supervisor, which rejoins the last channel.
 */
export function watchVoiceChannel(
  client: Client,
  guildId: string,
  channelId: string,
  onEmpty: () => void,
): VoiceChannelWatch {
  let watched = channelId;

  const endIfEmpty = (guild: Guild) => {
    const channel = guild.channels.cache.get(watched);
    if (!channel?.isVoiceBased()) return;
    const humanCount = [...channel.members.values()].filter((m) => !m.user.bot).length;
    if (humanCount === 0) onEmpty();
  };

  const handler = (oldState: VoiceState, newState: VoiceState) => {
    if (newState.guild.id !== guildId) return;
    if (newState.id === client.user?.id) {
      if (newState.channelId && newState.channelId !== watched) {
        console.log(`[session] moved to voice channel ${newState.channelId} — ${guildId}`);
        watched = newState.channelId;
        endIfEmpty(newState.guild);
      }
      return;
    }
    if (oldState.channelId !== watched) return;
    if (oldState.member?.user.bot) return;
    endIfEmpty(oldState.guild);
  };

  client.on(Events.VoiceStateUpdate, handler);
  return {
    get channelId() {
      return watched;
    },
    stop: () => {
      client.off(Events.VoiceStateUpdate, handler);
    },
  };
}
