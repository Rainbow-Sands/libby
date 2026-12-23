import { Events, type Client, type Guild, type VoiceState } from "discord.js";

// Servers whose sessions from before a restart are not recovered yet. Libby
// may still rejoin voice there, so whoever tells her to stop meanwhile is
// remembered, in memory only: recovery asks before it rejoins. Whether they
// may stop the recording is checked then, since the database is often what
// recovery is waiting for.
export interface StopRequest {
  userId: string;
  // The session of the notice whose button was clicked; null for /stop.
  sessionId: string | null;
}

interface PendingRecovery {
  stopRequests: StopRequest[];
  removedFromVoice: boolean;
  // Until when a leave is Discord's own doing (see OLD_ENTRY_MS); 0 while no
  // gateway session has shown her in voice.
  oldEntryUntil: number;
}

// Discord may go on showing Libby in voice from before a crash, and drops that
// entry soon after she is back on a new gateway session. That looks exactly
// like a removal, but nobody asked her to stop. Granted once per recovery: a
// gateway that keeps reconnecting must not hide a removal for ever.
const OLD_ENTRY_MS = 60_000;

const pending = new Map<string, PendingRecovery>();

// Remembers what people ask of Libby in every server she is in, until
// endRecovery is called for it.
export function beginRecovery(client: Client): void {
  for (const guild of client.guilds.cache.values()) {
    pending.set(guild.id, {
      stopRequests: [],
      removedFromVoice: false,
      oldEntryUntil: oldEntryUntil(client, guild, client.readyTimestamp ?? Date.now()),
    });
  }
  const onVoiceState = (_old: VoiceState, state: VoiceState) => {
    if (state.id !== client.user?.id || state.channelId) return;
    const recovery = pending.get(state.guild.id);
    if (recovery && Date.now() >= recovery.oldEntryUntil) recovery.removedFromVoice = true;
  };
  // Another new gateway session, while recovery is still waiting.
  const onNewSession = (shardId: number) => {
    for (const guild of client.guilds.cache.values()) {
      const recovery = pending.get(guild.id);
      if (!recovery || recovery.oldEntryUntil || guild.shardId !== shardId) continue;
      recovery.oldEntryUntil = oldEntryUntil(client, guild, Date.now());
    }
  };
  client.on(Events.VoiceStateUpdate, onVoiceState);
  client.on(Events.ShardReady, onNewSession);
  stopWatching = () => {
    client.off(Events.VoiceStateUpdate, onVoiceState);
    client.off(Events.ShardReady, onNewSession);
  };
}

function oldEntryUntil(client: Client, guild: Guild, sessionBegan: number): number {
  const shown = client.user && guild.voiceStates.cache.get(client.user.id)?.channelId;
  return shown ? sessionBegan + OLD_ENTRY_MS : 0;
}

let stopWatching = () => {};

export function endRecovery(guildId: string): void {
  pending.delete(guildId);
  if (pending.size === 0) stopWatching();
}

// Returns false when the server has nothing left to recover.
export function requestStop(
  guildId: string,
  userId: string,
  sessionId: string | null = null,
): boolean {
  const recovery = pending.get(guildId);
  recovery?.stopRequests.push({ userId, sessionId });
  return recovery !== undefined;
}

// Whether the session must be closed instead of resumed: Libby was removed
// from voice, or someone asked her to stop whom mayStop lets. Asks about each
// request, including those that come in meanwhile, so nothing is missed when
// the caller rejoins right after a false.
export function stopWasAsked(
  guildId: string,
  sessionId: string,
  mayStop: MayStop,
): Promise<boolean> {
  return rememberStops(guildId)(sessionId, mayStop);
}

type MayStop = (userId: string) => Promise<boolean>;

// The same question, which can still be asked once recovery has ended.
export function rememberStops(
  guildId: string,
): (sessionId: string, mayStop: MayStop) => Promise<boolean> {
  const recovery = pending.get(guildId);
  return async (sessionId, mayStop) => {
    if (!recovery) return false;
    for (let next = 0; !recovery.removedFromVoice; next++) {
      const request = recovery.stopRequests[next];
      if (!request) return false;
      if (request.sessionId !== null && request.sessionId !== sessionId) continue;
      if (await mayStop(request.userId)) return true;
    }
    return true;
  };
}
