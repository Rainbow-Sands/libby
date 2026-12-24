import { getVoiceConnection } from "@discordjs/voice";
import {
  Events,
  GatewayCloseCodes,
  GatewayOpcodes,
  Status,
  type Client,
  type Guild,
} from "discord.js";
import { getActiveSession } from "./recording.ts";

// Whether Discord is telling the bot what happens in this server right now.
// While it isn't (the gateway is reconnecting, or Discord marked the server
// unavailable) the guild's cached channels and voice states are only the last
// ones heard, and a request to join voice can't be sent.
export function isGatewayUp(guild: Guild | undefined): boolean {
  return guild !== undefined && guild.available && guild.shard.status === Status.Ready;
}

// The gateway session the guild's shard is on, or null while it has none. A
// voice state names the session it belongs to. (discord.js types it private.)
export function gatewaySessionId(guild: Guild | undefined): string | null {
  const shard = guild?.shard;
  if (!shard) return null;
  const info = Reflect.get(shard, "sessionInfo") as { sessionId?: string } | null | undefined;
  return info?.sessionId ?? null;
}

export interface GatewayWatch {
  // From now on the bot doesn't hear who comes and goes.
  onLost: () => void;
  // The gateway session goes on, and what was missed has been replayed.
  onReplayed: () => void;
  // The bot is no longer in this server: a new gateway session doesn't list
  // it. discord.js keeps such a server in its cache, as available.
  onGuildGone: () => void;
  // Discord sent who is in voice afresh instead of each change: a new gateway
  // session, or the server back after a Discord outage. `channelId` is the
  // voice channel the bot is still in, which proves nobody removed it, or null.
  // `lostAt` is when the gateway connection dropped, if it did, from
  // performance.now(): the clock may be set before it is compared.
  onVoiceReplaced: (channelId: string | null, lostAt: number | null) => void;
}

// Reports what a new gateway session says about one server. Returns the stop
// function.
export function watchGatewaySessions(
  client: Client,
  guildId: string,
  { onLost, onReplayed, onGuildGone, onVoiceReplaced }: GatewayWatch,
): () => void {
  let lostAt: number | null = null;
  const isItsShard = (shardId: number) => client.guilds.cache.get(guildId)?.shardId === shardId;
  const onReconnecting = (shardId: number) => {
    if (!isItsShard(shardId)) return;
    lostAt ??= performance.now();
    onLost();
  };
  const onResume = (shardId: number) => {
    if (!isItsShard(shardId)) return;
    lostAt = null;
    onReplayed();
  };
  const onUnavailable = (guild: Guild) => {
    if (guild.id === guildId) onLost();
  };
  const onRaw = (packet: { t?: string | null; d?: unknown }, shardId: number) => {
    if (packet.t !== "READY" || !isItsShard(shardId)) return;
    const { guilds } = packet.d as { guilds: { id: string }[] };
    if (!guilds.some(({ id }) => id === guildId)) onGuildGone();
  };
  const onAvailable = (guild: Guild) => {
    if (guild.id !== guildId) return;
    const since = lostAt;
    lostAt = null;
    onVoiceReplaced(botVoiceChannelId(guild), since);
  };
  client.on(Events.ShardReconnecting, onReconnecting);
  client.on(Events.ShardResume, onResume);
  client.on(Events.Raw, onRaw);
  client.on(Events.GuildAvailable, onAvailable);
  client.on(Events.GuildUnavailable, onUnavailable);
  return () => {
    client.off(Events.ShardReconnecting, onReconnecting);
    client.off(Events.ShardResume, onResume);
    client.off(Events.Raw, onRaw);
    client.off(Events.GuildAvailable, onAvailable);
    client.off(Events.GuildUnavailable, onUnavailable);
  };
}

const GONE_HINTS: Partial<Record<number, string>> = {
  [GatewayCloseCodes.AuthenticationFailed]:
    "It no longer accepts DISCORD_TOKEN: it was reset in the developer portal (Bot), or is wrong.",
  [GatewayCloseCodes.DisallowedIntents]:
    "An intent was switched off in the developer portal (Bot › Privileged Gateway Intents).",
};

// Discord may be silent for 3 minutes while the bot waits for its session to
// resume: discord.js itself may need almost 2 to notice a dead connection. Counted
// in polls, not by the clock, which goes on while the process is paused.
const RESUME_POLL_MS = 5_000;
const RESUME_LIMIT_POLLS = 36;

export interface GatewayGoneOptions {
  // Hears why, before anything else does: discord.js destroys the voice
  // connections when Discord closes the gateway for good, which would end the
  // sessions instead of leaving them to the next process.
  onGone: (failure: string) => void;
  // Ends the watch, at a shutdown.
  signal: AbortSignal;
}

// The bot would stay up without hearing anyone, and only a new process gets it
// back. Either Discord closed the connection with a code discord.js doesn't
// reconnect after, or it never answers the request to resume the session, which
// discord.js waits for without a limit while its heartbeats are answered. Any
// other loss it recovers from by itself, however long that takes.
export function watchGatewayGone(client: Client, { onGone, signal }: GatewayGoneOptions): void {
  const gone = (failure: string) => {
    stop();
    onGone(failure);
  };
  const onDisconnect = ({ code }: { code: number }) => {
    const name = GatewayCloseCodes[code] ?? "unknown";
    const hint = GONE_HINTS[code];
    gone(
      `Discord closed the connection for good (code ${code}, ${name}).${hint ? ` ${hint}` : ""}`,
    );
  };
  // By shard, for how many polls it has waited without hearing anything. What was
  // missed is sent before the answer, so any event starts the count again, and so
  // does a new connection; the answers to heartbeats aren't events.
  const silentPolls = new Map<number, number>();
  const onEvent = (_packet: unknown, shardId: number) => void silentPolls.delete(shardId);
  const onReconnecting = (shardId: number) => void silentPolls.delete(shardId);
  const timer = setInterval(() => {
    for (const [shardId, { status }] of client.ws.shards) {
      if (status !== Status.Resuming) {
        silentPolls.delete(shardId);
        continue;
      }
      const polls = (silentPolls.get(shardId) ?? 0) + 1;
      silentPolls.set(shardId, polls);
      if (polls < RESUME_LIMIT_POLLS) continue;
      gone("Discord never answered the request to resume the connection.");
      return;
    }
  }, RESUME_POLL_MS);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    signal.removeEventListener("abort", stop);
    client.off(Events.ShardDisconnect, onDisconnect);
    client.off(Events.Raw, onEvent);
    client.off(Events.ShardReconnecting, onReconnecting);
  };
  client.prependListener(Events.ShardDisconnect, onDisconnect);
  client.on(Events.Raw, onEvent);
  client.on(Events.ShardReconnecting, onReconnecting);
  signal.addEventListener("abort", stop, { once: true });
}

function botVoiceChannelId(guild: Guild): string | null {
  const id = guild.client.user?.id;
  return (id && guild.voiceStates.cache.get(id)?.channelId) || null;
}

// A session that ended while the gateway was down, or on a dead connection
// nobody had noticed yet, never told Discord that the bot left voice. Whenever
// the gateway is back, the bot leaves every channel it isn't recording in.
export function leaveForgottenChannels(client: Client): void {
  const leave = (shardId: number) => {
    for (const guild of client.guilds.cache.values()) {
      if (guild.shardId !== shardId || botVoiceChannelId(guild) === null) continue;
      if (getActiveSession(guild.id) || getVoiceConnection(guild.id)) continue;
      console.log(`[session] leaving a voice channel nothing records — ${guild.id}`);
      guild.shard.send({
        op: GatewayOpcodes.VoiceStateUpdate,
        d: { guild_id: guild.id, channel_id: null, self_mute: false, self_deaf: false },
      });
    }
  };
  client.on(Events.ShardReady, leave);
  client.on(Events.ShardResume, leave);
}
