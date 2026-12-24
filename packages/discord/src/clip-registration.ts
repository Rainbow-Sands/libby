import { SessionNotRecordingError } from "@rainbot/db";

// What came of telling Postgres about a new clip.
// - registered: it has a row, so its audio can be saved.
// - ended: Postgres answered that the session is there and its recording ended.
// - refused: Postgres answered that it doesn't record this session, and doesn't
//   say that it ended: it isn't in this database.
// - unregistered: recording stopped before Postgres answered. The clip keeps
//   its file and sidecar, and is registered at shutdown or by recovery.
export type Registration = "registered" | "ended" | "refused" | "unregistered";

// Waits between attempts; the last one repeats for as long as it takes.
export const REGISTRATION_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000,
];
// How long an attempt in progress may still take once recording stops, so a
// database that never answers can't hold up leaving voice.
export const REGISTRATION_STOP_GRACE_MS = 5_000;

// Registers a clip, trying again until the database answers or recording
// stops (`stopped`). `register` must be safe to repeat. Never rejects.
export async function registerClip(
  register: () => Promise<void>,
  stopped: AbortSignal,
  segmentId: string,
): Promise<Registration> {
  let giveUp!: (answer: Registration) => void;
  const givenUp = new Promise<Registration>((resolve) => (giveUp = resolve));
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let endWait: (() => void) | undefined;
  const onStop = () => {
    endWait?.();
    graceTimer = setTimeout(() => giveUp("unregistered"), REGISTRATION_STOP_GRACE_MS);
  };
  stopped.addEventListener("abort", onStop, { once: true });
  if (stopped.aborted) onStop();

  try {
    for (let attempt = 0; ; attempt++) {
      const answer = await Promise.race([
        register().then(
          (): Registration => "registered",
          (error: unknown): Registration | null => {
            const refused = error instanceof SessionNotRecordingError;
            // Once per clip: an outage would otherwise fill the log.
            if (refused || attempt === 0) {
              console.error(`[session] could not register segment ${segmentId}:`, error);
            }
            if (!refused) return null;
            return error.ended ? "ended" : "refused";
          },
        ),
        givenUp,
      ]);
      if (answer === "registered" && attempt > 0) {
        console.log(`[session] registered segment ${segmentId} on attempt ${attempt + 1}`);
      }
      if (answer) return answer;
      if (!stopped.aborted) {
        const delays = REGISTRATION_RETRY_DELAYS_MS;
        const delay = delays[Math.min(attempt, delays.length - 1)]!;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve) => {
          endWait = resolve;
          timer = setTimeout(resolve, delay);
        });
        clearTimeout(timer);
      }
      if (stopped.aborted) return "unregistered";
    }
  } finally {
    stopped.removeEventListener("abort", onStop);
    clearTimeout(graceTimer);
  }
}
