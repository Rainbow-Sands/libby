// The steps of ending a recording session, in order. session.ts supplies the
// real ones; tests supply fakes.
export interface SessionEndSteps {
  // Stop accepting new activations and stop watching the voice connection.
  stopListening: () => void;
  waitForRegistrations: () => Promise<void>;
  // DB: recording -> closing.
  beginShutdown: () => Promise<void>;
  // Finalize every clip still recording. Never rejects.
  finishActivations: () => Promise<void>;
  // Leave voice and free the guild for a new /start.
  releaseVoice: () => void;
  // Uploads still running when the ender stops waiting carry on.
  waitForUploads: () => Promise<void>;
  // Must return soon after the signal aborts, starting no more uploads.
  saveLeftoverClips: (signal: AbortSignal) => Promise<void>;
  // DB: closing -> transcribing.
  finishShutdown: () => Promise<void>;
  removeSavedClips: () => Promise<void>;
}

export interface SessionEndOptions {
  // Delays between attempts at each database transition.
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  // How long to wait, in all, for uploads and leftover clips.
  saveTimeoutMs?: number;
}

export interface SessionEnder {
  // Ends the session. Concurrent calls share one attempt. A rejected attempt
  // is not cached: calling again resumes from the step that failed.
  end: () => Promise<void>;
}

// Thrown once the bot has left voice but the session could not be closed in
// the database. The row stays `recording` or `closing`, which startup recovery
// finishes; calling end() again retries now.
export class SessionShutdownIncompleteError extends Error {
  constructor(cause: unknown) {
    super("the recording stopped, but the session could not be closed", { cause });
    this.name = "SessionShutdownIncompleteError";
  }
}

// About 15 seconds in all, well inside the 15 minutes a deferred /stop reply
// stays editable.
export const SHUTDOWN_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];

// Longer than one clip's retries (about a minute). Storage that hangs must not
// hold the session `closing`, which also refuses the next /start.
export const SAVE_TIMEOUT_MS = 90_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Waits for the promise, or until the signal aborts, whichever is first. The
// work itself is not stopped, and its later rejection is ignored.
export function unlessAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stopWaiting = () => resolve();
    if (signal.aborted) stopWaiting();
    signal.addEventListener("abort", stopWaiting, { once: true });
    promise
      .then(() => resolve(), reject)
      .finally(() => signal.removeEventListener("abort", stopWaiting));
  });
}

async function withRetry(
  label: string,
  step: () => Promise<void>,
  delaysMs: readonly number[],
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await step();
      return;
    } catch (error) {
      const delay = delaysMs[attempt];
      if (delay === undefined) throw error;
      console.error(
        `[session] ${label} failed (attempt ${attempt + 1}/${delaysMs.length + 1}), retrying:`,
        error,
      );
      await sleep(delay);
    }
  }
}

export function createSessionEnder(
  steps: SessionEndSteps,
  {
    retryDelaysMs = SHUTDOWN_RETRY_DELAYS_MS,
    sleep = defaultSleep,
    saveTimeoutMs = SAVE_TIMEOUT_MS,
  }: SessionEndOptions = {},
): SessionEnder {
  let stopped = false;
  let begun = false;
  let released = false;
  let done = false;
  let ending: Promise<void> | null = null;

  const run = async () => {
    try {
      if (!stopped) {
        steps.stopListening();
        await steps.waitForRegistrations();
        stopped = true;
      }
      if (!begun) {
        try {
          await withRetry("beginning shutdown", steps.beginShutdown, retryDelaysMs, sleep);
          begun = true;
        } catch (error) {
          // Finalize the clips anyway: their segments are registered, so
          // recovery can still close the session around them.
          if (!released) await steps.finishActivations();
          throw new SessionShutdownIncompleteError(error);
        }
      }
      if (!released) await steps.finishActivations();
    } finally {
      // Whatever happened above, the bot must not stay in voice recording
      // nothing, and the guild must be free for a new /start.
      if (!released) {
        released = true;
        try {
          steps.releaseVoice();
        } catch (error) {
          console.error("[session] could not leave voice:", error);
        }
      }
    }

    // An upload retries for longer than the finalize deadline, so it gets
    // more time here. One still running after that keeps its file and carries
    // on: its clip stays `recording`, so the transcript waits for it.
    const saving = new AbortController();
    const saveTimer = setTimeout(() => {
      console.error(
        `[session] clips still uploading after ${saveTimeoutMs}ms, closing the session without waiting`,
      );
      saving.abort();
    }, saveTimeoutMs);
    try {
      await unlessAborted(steps.waitForUploads(), saving.signal);
      // Give clips whose upload failed during the session another chance
      // before the session closes on them.
      await steps
        .saveLeftoverClips(saving.signal)
        .catch((error: unknown) =>
          console.error("[session] could not save leftover clips:", error),
        );
      clearTimeout(saveTimer);
      await withRetry("finishing shutdown", steps.finishShutdown, retryDelaysMs, sleep).catch(
        (error: unknown) => {
          throw new SessionShutdownIncompleteError(error);
        },
      );
    } finally {
      clearTimeout(saveTimer);
      // A clean-up failure must not hide why the shutdown failed.
      await steps
        .removeSavedClips()
        .catch((error: unknown) => console.error("[session] could not remove saved clips:", error));
    }
    done = true;
  };

  return {
    end: () => {
      if (done) return Promise.resolve();
      if (ending) return ending;
      ending = run().finally(() => {
        ending = null;
      });
      return ending;
    },
  };
}
