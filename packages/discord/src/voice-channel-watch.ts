import { Events, type Client, type Guild, type VoiceState } from "discord.js";

// How long the recorded channel may stay empty of humans before the session
// ends. Everyone dropping at once (a Discord hiccup, a channel hop, a break)
// shouldn't end the session or split it in two.
export const DEFAULT_EMPTY_CHANNEL_GRACE_MS = 2 * 60_000;

// setTimeout fires at once for a longer delay.
const MAX_GRACE_SECONDS = Math.floor(2 ** 31 / 1000) - 1;

// Parses EMPTY_CHANNEL_GRACE_SECONDS (env.ts): whole seconds, 0 ends at once,
// blank keeps the default.
export function emptyChannelGraceMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_EMPTY_CHANNEL_GRACE_MS;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_GRACE_SECONDS) {
    throw new Error(
      `EMPTY_CHANNEL_GRACE_SECONDS must be whole seconds from 0 to ${MAX_GRACE_SECONDS}, got "${value}"`,
    );
  }
  return seconds * 1000;
}

// "2 minutes", "90 seconds": for the notice posted when the grace period starts.
export function describeDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

export interface VoiceChannelWatchOptions {
  // Called once the channel stays empty of humans for the whole grace period.
  onEmpty: () => void;
  // Called when the grace period starts, with its length.
  onGraceStart?: (graceMs: number) => void;
  // Called when a human comes back during the grace period.
  onGraceCancel?: () => void;
  graceMs?: number;
}

export interface VoiceChannelWatch {
  // The voice channel the bot is recording in right now.
  readonly channelId: string;
  // Checks the channel now rather than on the next voice update. A session
  // resumed after a restart may come back to a channel everyone already left,
  // and no voice update would ever arrive to end it.
  checkNow: () => void;
  // Stops watching and cancels a pending grace period.
  stop: () => void;
}

/**
 * Calls `onEmpty` when the channel the bot is recording in has had no humans
 * for `graceMs`. A human joining during the grace period cancels it. The bot
 * can be moved to another channel, and its voice connection follows the move,
 * so the watched channel follows the bot's own voice state. A bot voice state
 * without a channel (kicked or disconnected) is left to the connection
 * supervisor, which rejoins the last channel.
 */
export function watchVoiceChannel(
  client: Client,
  guildId: string,
  channelId: string,
  {
    onEmpty,
    onGraceStart,
    onGraceCancel,
    graceMs = DEFAULT_EMPTY_CHANNEL_GRACE_MS,
  }: VoiceChannelWatchOptions,
): VoiceChannelWatch {
  let watched = channelId;
  let stopped = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  // null when the channel isn't in the cache, so its state is unknown.
  const isEmpty = (guild: Guild): boolean | null => {
    const channel = guild.channels.cache.get(watched);
    if (!channel?.isVoiceBased()) return null;
    return ![...channel.members.values()].some((m) => !m.user.bot);
  };

  const clearGrace = () => {
    if (graceTimer === null) return false;
    clearTimeout(graceTimer);
    graceTimer = null;
    return true;
  };

  const check = (guild: Guild) => {
    const empty = isEmpty(guild);
    if (empty === null) return;
    if (!empty) {
      if (clearGrace()) {
        console.log(`[session] someone rejoined, not ending — ${guildId}`);
        onGraceCancel?.();
      }
      return;
    }
    if (graceTimer !== null) return;
    if (graceMs <= 0) {
      onEmpty();
      return;
    }
    console.log(`[session] voice channel empty, ending in ${graceMs}ms — ${guildId}`);
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (stopped) return;
      // A missed update must not end a session someone is still in.
      if (isEmpty(guild) === false) return;
      onEmpty();
    }, graceMs);
    onGraceStart?.(graceMs);
  };

  const handler = (oldState: VoiceState, newState: VoiceState) => {
    if (newState.guild.id !== guildId) return;
    if (newState.id === client.user?.id) {
      if (newState.channelId && newState.channelId !== watched) {
        console.log(`[session] moved to voice channel ${newState.channelId} — ${guildId}`);
        watched = newState.channelId;
        check(newState.guild);
      }
      return;
    }
    if (oldState.channelId !== watched && newState.channelId !== watched) return;
    if ((newState.member ?? oldState.member)?.user.bot) return;
    check(newState.guild);
  };

  client.on(Events.VoiceStateUpdate, handler);
  return {
    checkNow: () => {
      if (stopped) return;
      const guild = client.guilds.cache.get(guildId);
      if (guild) check(guild);
    },
    get channelId() {
      return watched;
    },
    stop: () => {
      stopped = true;
      clearGrace();
      client.off(Events.VoiceStateUpdate, handler);
    },
  };
}
