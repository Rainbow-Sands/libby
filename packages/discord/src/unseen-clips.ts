// The gateway notices a drop of the network later than the voice connection,
// which may be back by then.
const NOTICED_LATE_MS = 2 * 60_000;

// Neither may come from the clock: it can be set back, and two things can happen
// in the same millisecond, after which a stranger's clip would seem to have begun
// while someone from the session was still talking, and be kept.
interface Moment {
  // Its place among all of them.
  nth: number;
  // For how long ago it was.
  at: number;
}

interface Clip {
  segmentId: string;
  userId: string;
  startedAt: Moment;
  // Null while it is being recorded.
  endedAt: Moment | null;
  // Whether a check passed while it was open, so that it is the session's.
  confirmed: boolean;
}

export interface UnseenClips {
  // A clip has begun. Returns what to call once it has ended.
  add: (segmentId: string, userId: string) => () => void;
  // Discord stopped telling the bot who comes and goes.
  gatewayLost: () => void;
  // The bot has been told who is in voice now.
  gatewayBack: () => void;
  // Someone from the session is there, and so everyone there is part of it.
  confirmed: () => void;
  // The clips, begun since the gateway was lost, of people the session never
  // met, except those that began before the last of the session's people was
  // done talking: a newcomer heard along with the group was probably part of it.
  ofStrangers: () => string[];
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
  let moments = 0;
  const moment = (): Moment => ({ nth: moments++, at: performance.now() });
  const isKnown = (clip: Clip) => clip.confirmed || knows(clip.userId);

  return {
    add: (segmentId, userId) => {
      const startedAt = moment();
      const now = startedAt.at;
      // Recording goes on, long enough for a drop of voice to have been noticed too.
      if (backAt !== null && now - backAt > NOTICED_LATE_MS) lostAt = backAt = null;
      // A later loss reaches back no further than this.
      if (lostAt === null)
        clips = clips.filter((c) => now - (c.endedAt?.at ?? now) <= NOTICED_LATE_MS);
      const clip: Clip = { segmentId, userId, startedAt, endedAt: null, confirmed: false };
      clips.push(clip);
      return () => (clip.endedAt = moment());
    },
    gatewayLost: () => {
      lostAt ??= performance.now();
      backAt = null;
    },
    gatewayBack: () => {
      if (lostAt !== null) backAt = performance.now();
    },
    confirmed: () => {
      // Said without the gateway, it only means that voice is back.
      if (backAt === null) return;
      lostAt = backAt = null;
      // One still open may run on into the next gap, and somebody be heard along with it.
      clips = clips.filter((clip) => clip.endedAt === null);
      for (const clip of clips) clip.confirmed = true;
    },
    ofStrangers: () => {
      if (lostAt === null) return [];
      const since = lostAt - NOTICED_LATE_MS;
      const lastKnown = Math.max(...clips.filter(isKnown).map((c) => c.endedAt?.nth ?? Infinity));
      return clips
        .filter((c) => !isKnown(c) && c.startedAt.at >= since && c.startedAt.nth > lastKnown)
        .map((c) => c.segmentId);
    },
  };
}
