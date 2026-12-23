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

export interface UnfinishedShutdown {
  sessionId: string;
  retry: () => Promise<void>;
}

// Sessions that left voice but could not be closed in the database, by guild.
// /stop retries them; otherwise startup recovery finishes them.
const unfinishedShutdowns = new Map<string, UnfinishedShutdown>();

export function getUnfinishedShutdown(guildId: string): UnfinishedShutdown | null {
  return unfinishedShutdowns.get(guildId) ?? null;
}

export function setUnfinishedShutdown(guildId: string, shutdown: UnfinishedShutdown | null): void {
  if (shutdown === null) {
    unfinishedShutdowns.delete(guildId);
  } else {
    unfinishedShutdowns.set(guildId, shutdown);
  }
}
