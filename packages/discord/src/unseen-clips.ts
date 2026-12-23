// The gateway notices a drop of the network later than the voice connection,
// which may be back by then.
const NOTICED_LATE_MS = 2 * 60_000;

interface Clip {
  segmentId: string;
  userId: string;
  startedAt: number;
  // When the speaker stopped, null while they talk.
  endedAt: number | null;
}

export interface UnseenClips {
  // A clip has begun. Returns what to call once its speaker has stopped.
  add: (segmentId: string, userId: string) => (stoppedAt: number) => void;
  // Discord stopped telling the bot who comes and goes.
  gatewayLost: (at?: number) => void;
  // The bot has been told who is in voice now.
  gatewayBack: () => void;
  // Someone from the session is there, and so everyone there is part of it.
  confirmed: () => void;
  // The clips, begun since the gateway was lost, of people the session never
  // met.
  ofStrangers: () => string[];
  // The same, for a session that ends before anyone could be checked: none if
  // someone from the session was heard too, since a newcomer was then probably
  // talking with the group.
  ofStrangersAlone: () => string[];
}

/**
 * Remembers whose clips the bot may have recorded without seeing them come. A voice
 * connection can recover while the gateway is still down, and the bot then
 * records whoever is in the channel: the people it knew may be gone, and a stranger
 * there instead. If that turns out to be so, these clips are not the session's.
 */
export function trackUnseenClips(knows: (userId: string) => boolean): UnseenClips {
  let clips: Clip[] = [];
  let lostAt: number | null = null;
  let backAt: number | null = null;

  const strangersClips = (): Clip[] => {
    if (lostAt === null) return [];
    const since = lostAt - NOTICED_LATE_MS;
    return clips.filter((clip) => clip.startedAt >= since && !knows(clip.userId));
  };

  return {
    add: (segmentId, userId) => {
      const now = Date.now();
      // Recording goes on, long enough for a drop of voice to have been noticed too.
      if (backAt !== null && now - backAt > NOTICED_LATE_MS) lostAt = backAt = null;
      // A later loss reaches back no further than this.
      if (lostAt === null) clips = clips.filter((c) => now - (c.endedAt ?? now) <= NOTICED_LATE_MS);
      const clip: Clip = { segmentId, userId, startedAt: now, endedAt: null };
      clips.push(clip);
      return (stoppedAt) => (clip.endedAt = Math.max(clip.startedAt, stoppedAt));
    },
    gatewayLost: (at = Date.now()) => {
      lostAt ??= at;
      backAt = null;
    },
    gatewayBack: () => {
      if (lostAt !== null) backAt = Date.now();
    },
    confirmed: () => {
      // Said without the gateway, it only means that voice is back.
      if (backAt === null) return;
      lostAt = backAt = null;
      clips = [];
    },
    ofStrangers: () => strangersClips().map((clip) => clip.segmentId),
    ofStrangersAlone: () => {
      const theirs = strangersClips();
      // Before the loss was noticed, only being heard after a stranger shows
      // that the two were there together.
      const since = Math.min(lostAt ?? 0, ...theirs.map((clip) => clip.startedAt));
      const together = clips.some(
        (clip) => knows(clip.userId) && (clip.endedAt ?? Date.now()) >= since,
      );
      return together ? [] : theirs.map((clip) => clip.segmentId);
    },
  };
}
