// How often the bot tells Postgres it still holds a recording. Far below
// RECORDING_STALL_MINUTES (30 by default, 5 at least), so a missed beat or a
// restart for a deploy never makes a live recording look stalled.
export const RECORDING_HEARTBEAT_MS = 60_000;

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
}

// Beats at once and then every interval while the recording is attached,
// one beat at a time. Returns the stop function; nothing beats after it.
export function startRecordingHeartbeat(options: RecordingHeartbeatOptions): () => void {
  let stopped = false;
  let beating = false;
  const tick = async () => {
    if (stopped || beating || !options.inVoice()) return;
    beating = true;
    try {
      const recording = await options.beat();
      if (!recording && !stopped) {
        stop();
        console.log(`[session] ${options.label} is no longer recording in Postgres, ending it`);
        options.onSessionGone();
      }
    } catch (error) {
      // The next beat tries again; a database blip doesn't end a recording.
      console.error(`[session] could not record heartbeat for ${options.label}:`, error);
    } finally {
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
