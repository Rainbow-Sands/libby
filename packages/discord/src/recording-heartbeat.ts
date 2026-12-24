// How often the bot tells Postgres it still holds a recording. Far below
// RECORDING_STALL_MINUTES (30 by default, 15 at least), so a missed beat or a
// restart for a deploy never makes a live recording look stalled.
export const RECORDING_HEARTBEAT_MS = 60_000;
// How long one beat may take. The database client's own limit (limitQueries)
// is for each query and can end later than this, and a beat that is late
// would hold off the next one, so a live recording would read as stalled. A beat past this is
// given up (its result ignored) and the next one is sent on time.
export const RECORDING_HEARTBEAT_TIMEOUT_MS = 30_000;
// A failed beat is sent again after these delays, since the pages go by what
// the last one said about voice. After that the next minute's is soon enough.
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000];
// How long the bot goes on beating after it lost voice. It is still trying to
// rejoin and will carry on the same session, so a network or Discord outage of
// up to an hour must not show the session as stalled, with an offer to stop
// it. After that the beats stop, the recording reads as stalled once
// RECORDING_STALL_MINUTES more have passed, and an admin can end it. The bot
// keeps trying meanwhile, and its first beat back in voice clears the stall.
export const AWAY_BEAT_LIMIT_MS = 60 * 60_000;

export interface RecordingHeartbeatOptions {
  // Records one beat. False when the session no longer records under this
  // run (closed, or stopped from the admin failures page while the bot was
  // away), so the bot should end its side of it.
  beat: () => Promise<boolean>;
  // Whether the bot is in voice and hearing the channel right now. Beats go
  // on for awayLimitMs after it last was, and then stop: a connection that
  // never comes back should let the recording read as stalled.
  inVoice: () => boolean;
  onSessionGone: () => void;
  label: string;
  intervalMs?: number;
  timeoutMs?: number;
  awayLimitMs?: number;
}

// Beats at once and then every interval while the recording is attached,
// one beat at a time. Nothing beats after stop().
export function startRecordingHeartbeat(options: RecordingHeartbeatOptions): {
  stop: () => void;
  // Beats now rather than at the next interval, as when the bot lost voice or
  // is back.
  beatNow: () => void;
} {
  let stopped = false;
  let beating = false;
  // Asked for while a beat was under way, which may carry older news.
  let again = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  // When a tick first found the bot out of voice since it was last in it, from
  // performance.now().
  let awaySince: number | null = null;
  const holdsRecording = () => {
    if (options.inVoice()) {
      awaySince = null;
      return true;
    }
    awaySince ??= performance.now();
    return performance.now() - awaySince < (options.awayLimitMs ?? AWAY_BEAT_LIMIT_MS);
  };
  const tick = async () => {
    if (stopped || !holdsRecording() || beating) return;
    beating = true;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutMs = options.timeoutMs ?? RECORDING_HEARTBEAT_TIMEOUT_MS;
      const timedOut = new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error(`heartbeat took longer than ${timeoutMs}ms`)),
          timeoutMs,
        );
      });
      const beat = options.beat();
      // One given up on may still reach Postgres after a newer one, with what
      // is no longer true. The newest is then sent once more.
      let givenUp = false;
      const late = () => {
        if (givenUp) beatOnce();
      };
      beat.then(late, late);
      const recording = await Promise.race([beat, timedOut]).catch((error: unknown) => {
        givenUp = true;
        throw error;
      });
      failures = 0;
      if (!recording && !stopped) {
        stop();
        console.log(`[session] ${options.label} is no longer recording in Postgres, ending it`);
        options.onSessionGone();
      }
    } catch (error) {
      // It is tried again; a database blip doesn't end a recording.
      console.error(`[session] could not record heartbeat for ${options.label}:`, error);
      const delay = RETRY_DELAYS_MS[failures++];
      clearTimeout(retry);
      if (delay !== undefined && !stopped) retry = setTimeout(() => void tick(), delay);
    } finally {
      clearTimeout(deadline);
      beating = false;
    }
    if (again) {
      again = false;
      await tick();
    }
  };
  const beatOnce = () => {
    if (beating) again = true;
    else void tick();
  };
  const beatNow = () => {
    // News of its own, so it gets all the retries, also late in an outage.
    failures = 0;
    beatOnce();
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? RECORDING_HEARTBEAT_MS);
  const stop = () => {
    stopped = true;
    clearTimeout(retry);
    clearInterval(timer);
  };
  void tick();
  return { stop, beatNow };
}
