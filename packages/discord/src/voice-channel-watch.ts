import { Events, type Client, type Guild, type VoiceState } from "discord.js";
import { isGatewayUp } from "./gateway.ts";

// How long the recorded channel may stay empty of humans before the session
// ends. Everyone dropping at once (a Discord hiccup, a channel hop, a break)
// shouldn't end the session or split it in two.
export const DEFAULT_EMPTY_CHANNEL_GRACE_MS = 15 * 60_000;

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

// How often to look whether the gateway is back once a grace period has run
// out without it.
const GATEWAY_POLL_MS = 1_000;

export interface VoiceChannelWatchOptions {
  // Whether those who are there now count. People who don't belong to the
  // session neither end a wait nor, when they came during one, keep the next
  // from beginning. By default everyone counts.
  counts?: (waiting: boolean) => boolean;
  // When the last of them left, if that was before a restart.
  emptySince?: number | null;
  // Called once the channel stays empty of humans for the whole grace period.
  onEmpty: () => void;
  // Called when the grace period starts, with its length.
  onGraceStart?: (graceMs: number) => void;
  // Called when a human comes back during the grace period.
  onGraceCancel?: () => void;
  // Called when the bot was moved to another voice channel.
  onMoved?: (channelId: string) => void;
  graceMs?: number;
}

export interface VoiceChannelWatch {
  // The voice channel the bot is recording in right now.
  readonly channelId: string;
  // When the last one left, in ms since 1970; null unless she waits for someone
  // to come back.
  // Kept once the watch has stopped.
  readonly emptySince: number | null;
  // Checks the channel now rather than on the next voice update. A session
  // resumed after a restart may come back to a channel everyone already left,
  // and no voice update would ever arrive to end it.
  checkNow: () => void;
  // Someone from the session was heard whom Discord doesn't show in the channel.
  // The time starts again, as nothing will tell when they leave.
  heard: () => void;
  // Someone asked for the session to go on. A pending grace period starts again,
  // which doesn't change when everyone left.
  extend: () => void;
  // Stops watching and cancels a pending grace period.
  stop: () => void;
}

/**
 * Calls `onEmpty` when the channel the bot is recording in has had no humans
 * for `graceMs`. A human joining during the grace period cancels it if `counts`
 * says so. The bot
 * can be moved to another channel, and its voice connection follows the move,
 * so the watched channel follows the bot's own voice state. A bot voice state
 * without a channel (kicked or disconnected) is left to the connection
 * supervisor.
 *
 * While the gateway is down nobody's coming or going is heard, so a grace
 * period that runs out then ends nothing. Once the gateway is back the channel
 * is checked again, and gets a new grace period if it is empty.
 */
export function watchVoiceChannel(
  client: Client,
  guildId: string,
  channelId: string,
  {
    onEmpty,
    onGraceStart,
    onGraceCancel,
    onMoved,
    counts = () => true,
    emptySince: emptyBefore = null,
    graceMs = DEFAULT_EMPTY_CHANNEL_GRACE_MS,
  }: VoiceChannelWatchOptions,
): VoiceChannelWatch {
  let watched = channelId;
  let stopped = false;
  let emptySince = emptyBefore;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  // null when the channel isn't in the cache, so its state is unknown.
  const isEmpty = (guild: Guild): boolean | null => {
    const channel = guild.channels.cache.get(watched);
    if (!channel?.isVoiceBased()) return null;
    if (![...channel.members.values()].some((m) => !m.user.bot)) return true;
    return !counts(emptySince !== null);
  };

  const follow = (movedTo: string) => {
    if (movedTo === watched) return;
    console.log(`[session] moved to voice channel ${movedTo} — ${guildId}`);
    watched = movedTo;
    onMoved?.(movedTo);
  };

  const clearGrace = () => {
    if (graceTimer === null) return false;
    clearTimeout(graceTimer);
    graceTimer = null;
    return true;
  };

  const expire = (guild: Guild, waited = false) => {
    if (stopped) return;
    if (!isGatewayUp(guild)) {
      if (!waited) console.log(`[session] can't see who is in voice, waiting to end — ${guildId}`);
      graceTimer = setTimeout(() => expire(guild, true), GATEWAY_POLL_MS);
      return;
    }
    if (waited) {
      const empty = isEmpty(guild);
      // Everyone gets the whole grace period again, unless someone is back.
      if (empty) graceTimer = null;
      if (empty !== null) {
        check(guild);
        return;
      }
    }
    graceTimer = null;
    // A missed update must not end a session someone is still in.
    if (isEmpty(guild) === false) return;
    onEmpty();
  };

  const check = (guild: Guild) => {
    const empty = isEmpty(guild);
    if (empty === null) return;
    // A new grace period doesn't change when they left.
    emptySince = empty ? (emptySince ?? Date.now()) : null;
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
    graceTimer = setTimeout(() => expire(guild), graceMs);
    onGraceStart?.(graceMs);
  };

  const handler = (oldState: VoiceState, newState: VoiceState) => {
    if (newState.guild.id !== guildId) return;
    if (newState.id === client.user?.id) {
      if (newState.channelId && newState.channelId !== watched) {
        follow(newState.channelId);
        check(newState.guild);
      }
      return;
    }
    if (oldState.channelId !== watched && newState.channelId !== watched) return;
    if ((newState.member ?? oldState.member)?.user.bot) return;
    check(newState.guild);
  };

  const checkNow = () => {
    if (stopped) return;
    const guild = client.guilds.cache.get(guildId);
    if (guild) check(guild);
  };
  // A new gateway session, or the server is back after a Discord outage: the
  // guild's voice states were replaced without a voice update for each.
  const onGuildAvailable = (guild: Guild) => {
    if (stopped || guild.id !== guildId) return;
    const botChannelId = client.user && guild.voiceStates.cache.get(client.user.id)?.channelId;
    if (botChannelId) follow(botChannelId);
    check(guild);
  };

  const extend = () => {
    if (stopped || graceTimer === null) return;
    clearTimeout(graceTimer);
    const guild = client.guilds.cache.get(guildId);
    if (guild) graceTimer = setTimeout(() => expire(guild), graceMs);
  };

  client.on(Events.VoiceStateUpdate, handler);
  client.on(Events.GuildAvailable, onGuildAvailable);
  return {
    checkNow,
    heard: () => {
      if (stopped || graceTimer === null) return;
      emptySince = Date.now();
      extend();
    },
    extend,
    get channelId() {
      return watched;
    },
    get emptySince() {
      return emptySince;
    },
    stop: () => {
      stopped = true;
      clearGrace();
      client.off(Events.VoiceStateUpdate, handler);
      client.off(Events.GuildAvailable, onGuildAvailable);
    },
  };
}
