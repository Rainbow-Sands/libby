interface RecordingSession {
  sessionId: string;
  // The campaign being recorded, whose setting decides who may stop it.
  campaignId: string;
  segmentCount: number;
  // When recording began; a session resumed after a restart keeps its original start.
  startedAt: Date;
  end: () => Promise<void>;
  // Stops recording for a process shutdown without ending the session: the
  // active clips are finalized and uploaded, and the session stays open so
  // startup recovery resumes it.
  suspend: () => Promise<void>;
}

// One session per guild, multiple guilds per process.
const activeSessions = new Map<string, RecordingSession>();

export function getActiveSessions(): RecordingSession[] {
  return [...activeSessions.values()];
}

export function getActiveSession(guildId: string): RecordingSession | null {
  return activeSessions.get(guildId) ?? null;
}

export function setActiveSession(guildId: string, session: RecordingSession | null): void {
  if (session === null) {
    activeSessions.delete(guildId);
  } else {
    activeSessions.set(guildId, session);
  }
}

// Sessions that left voice but are not closed in the database, by guild. Each
// is called to save and close one, never to record: by /stop, and every few
// minutes by unsaved-clips.ts. A session's own shutdown removes itself once it
// is closed.
//
// Says what it did: closed the session, marked it failed, found nothing open,
// or could not tell yet whether anything is (closeGuildLater). It rejects when
// a session is still open.
export type ShutdownResult =
  | { did: "closed" | "failed"; sessionId: string }
  | { did: "nothing-open" | "unknown" };
// stopAsked: someone is asking for it, rather than Libby trying again herself.
export type FinishShutdown = (stopAsked?: boolean) => Promise<ShutdownResult>;
const unfinishedShutdowns = new Map<string, Set<FinishShutdown>>();

export function getUnfinishedShutdown(guildId: string): FinishShutdown | null {
  return unfinishedShutdowns.get(guildId)?.values().next().value ?? null;
}

export function getUnfinishedShutdowns(): FinishShutdown[] {
  return [...unfinishedShutdowns.values()].flatMap((shutdowns) => [...shutdowns]);
}

export function addUnfinishedShutdown(guildId: string, finish: FinishShutdown): void {
  const shutdowns = unfinishedShutdowns.get(guildId) ?? new Set();
  unfinishedShutdowns.set(guildId, shutdowns.add(finish));
}

export function removeUnfinishedShutdown(guildId: string, finish: FinishShutdown): void {
  const shutdowns = unfinishedShutdowns.get(guildId);
  shutdowns?.delete(finish);
  if (shutdowns?.size === 0) unfinishedShutdowns.delete(guildId);
}
