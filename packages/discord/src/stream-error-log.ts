// A speaker's receive stream fails on every packet that can't be decrypted,
// which can be all 50 of them a second.
export const LOG_INTERVAL_MS = 5_000;

// Logs a speaker's first stream error, then at most one per LOG_INTERVAL_MS,
// with how many went unlogged since the last.
export function createStreamErrorLog(): (userId: string, error: Error) => void {
  const speakers = new Map<string, { loggedAt: number; unlogged: number }>();
  return (userId, error) => {
    const speaker = speakers.get(userId);
    if (speaker && Date.now() - speaker.loggedAt < LOG_INTERVAL_MS) {
      speaker.unlogged++;
      return;
    }
    const more = speaker?.unlogged ? `, and ${speaker.unlogged} more since the last one` : "";
    console.error(`audio stream error (${userId})${more}:`, error);
    speakers.set(userId, { loggedAt: Date.now(), unlogged: 0 });
  };
}
