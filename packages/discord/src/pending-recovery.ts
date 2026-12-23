import { Events, type Client, type VoiceState } from "discord.js";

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
}

const pending = new Map<string, PendingRecovery>();

export function beginRecovery(guildId: string): void {
  pending.set(guildId, { stopRequests: [], removedFromVoice: false });
}

export function endRecovery(guildId: string): void {
  pending.delete(guildId);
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
export async function stopWasAsked(
  guildId: string,
  sessionId: string,
  mayStop: (userId: string) => Promise<boolean>,
): Promise<boolean> {
  const recovery = pending.get(guildId);
  if (!recovery) return false;
  for (let next = 0; !recovery.removedFromVoice; next++) {
    const request = recovery.stopRequests[next];
    if (!request) return false;
    if (request.sessionId !== null && request.sessionId !== sessionId) continue;
    if (await mayStop(request.userId)) return true;
  }
  return true;
}

// Notes when someone disconnects Libby from voice, where Discord may still
// show her from before the restart. Returns a function that stops watching.
export function watchForRemoval(client: Client, guildId: string): () => void {
  const handler = (_old: VoiceState, state: VoiceState) => {
    if (state.guild.id !== guildId || state.id !== client.user?.id || state.channelId) return;
    const recovery = pending.get(guildId);
    if (recovery) recovery.removedFromVoice = true;
  };
  client.on(Events.VoiceStateUpdate, handler);
  return () => client.off(Events.VoiceStateUpdate, handler);
}
