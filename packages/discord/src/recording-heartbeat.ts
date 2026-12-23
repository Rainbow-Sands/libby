// How often the bot tells Postgres it still holds a recording. Far below
// RECORDING_STALL_MINUTES (30 by default, 15 at least), so a missed beat or a
// restart for a deploy never makes a live recording look stalled.
export const RECORDING_HEARTBEAT_MS = 60_000;
// How long one beat may take. The database client's own limit (limitQueries)
// is for each query and can end later than this, and a beat that is late
// would hold off the next one, so a live recording would read as stalled. A beat past this is
// given up (its result ignored) and the next one is sent on time.
export const RECORDING_HEARTBEAT_TIMEOUT_MS = 30_000;

export interface RecordingHeartbeatOptions {
  // Records one beat. False when the session no longer records under this
  // run (closed, or stopped from the admin failures page while the bot was
  // away), so the bot should end its side of it.
  beat: () => Promise<boolean>;
  // Whether the bot is in voice and hearing the channel right now. No beat is
  // sent while it isn't: a connection that never comes back should let the
  // recording read as stalled.
  inVoice: () => boolean;
  onSessionGone: () => void;
  label: string;
  intervalMs?: number;
  timeoutMs?: number;
}

// Beats at once and then every interval while the recording is attached,
// one beat at a time. Returns the stop function; nothing beats after it.
export function startRecordingHeartbeat(options: RecordingHeartbeatOptions): () => void {
  let stopped = false;
  let beating = false;
  const tick = async () => {
    if (stopped || beating || !options.inVoice()) return;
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
      const recording = await Promise.race([options.beat(), timedOut]);
      if (!recording && !stopped) {
        stop();
        console.log(`[session] ${options.label} is no longer recording in Postgres, ending it`);
        options.onSessionGone();
      }
    } catch (error) {
      // The next beat tries again; a database blip doesn't end a recording.
      console.error(`[session] could not record heartbeat for ${options.label}:`, error);
    } finally {
      clearTimeout(deadline);
      beating = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? RECORDING_HEARTBEAT_MS);
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  void tick();
  return stop;
}
