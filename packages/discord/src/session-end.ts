import { createSaveLimit, unlessAborted, type SaveLimit, type SaveLimits } from "./save-limit.ts";
import { within } from "./within.ts";

// The steps of ending a recording session, in order. session.ts supplies the
// real ones; tests supply fakes.
export interface SessionEndSteps {
  // Stop accepting new activations and stop watching the voice connection.
  stopListening: () => void;
  waitForRegistrations: () => Promise<void>;
  // DB: recording -> closing.
  beginShutdown: () => Promise<void>;
  // Finalize every clip still recording, taking in at once what each has
  // received: the bot leaves voice right after. Never rejects.
  finishActivations: () => Promise<void>;
  // Leave voice and free the guild for a new /start.
  releaseVoice: () => void;
  // Calls saved for each clip saved meanwhile. Uploads still running when the
  // ender stops waiting carry on.
  waitForUploads: (saved: () => void) => Promise<void>;
  // Must return soon after the limit's signal aborts.
  // Rejects when the database can't be told about every clip.
  saveLeftoverClips: (limit: SaveLimit) => Promise<void>;
  // DB: closing -> transcribing.
  finishShutdown: () => Promise<void>;
  removeSavedClips: () => Promise<void>;
}

export interface SessionEndOptions {
  // Delays between attempts at each database transition.
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  // How long to wait for uploads and leftover clips together.
  saveLimits?: SaveLimits;
  // How long to wait for each attempt at a database step. One given up on may
  // still go through, which counts; every step is safe to repeat.
  beginTimeoutMs?: number;
  finishTimeoutMs?: number;
}

export interface SessionEnder {
  // Ends the session. Concurrent calls share one attempt. A rejected attempt
  // is not cached: calling again resumes from the step that failed.
  end: () => Promise<void>;
}

// Thrown once the bot has left voice but the session could not be closed in
// the database. The row stays `recording` or `closing` until end() is called
// again (by /stop, or every few minutes by unsaved-clips.ts) or startup
// recovery finishes it.
export class SessionShutdownIncompleteError extends Error {
  constructor(cause: unknown) {
    super("the recording stopped, but the session could not be closed", { cause });
    this.name = "SessionShutdownIncompleteError";
  }
}

// About 15 seconds in all when the database refuses, and about 3 minutes when
// it is silent and each attempt takes its limit (limitQueries), well inside the 15 minutes a deferred /stop reply
// stays editable.
export const SHUTDOWN_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

// A step that is given up on after `ms`, so that a database that hangs is asked
// again. A slow one may still do it afterwards: then the step is done, and no
// later try has to be faster.
function untilDone(step: () => Promise<void>, ms: number, what: string): () => Promise<void> {
  let done = false;
  const attempt = async () => {
    await step();
    done = true;
  };
  return async () => {
    if (!done) await within(attempt(), ms, what);
  };
}

// Rejects when saving goes on for more than graceMs after the limit: it waits
// for a database that hangs, not for storage.
async function withinLimit(
  saving: Promise<void>,
  signal: AbortSignal,
  graceMs: number,
): Promise<void> {
  await unlessAborted(saving, signal);
  await within(saving, graceMs, "saving leftover clips");
}

export function createSessionEnder(
  steps: SessionEndSteps,
  {
    retryDelaysMs = SHUTDOWN_RETRY_DELAYS_MS,
    sleep = defaultSleep,
    saveLimits,
    beginTimeoutMs = 5_000,
    finishTimeoutMs = 15_000,
  }: SessionEndOptions = {},
): SessionEnder {
  let stopped = false;
  const begin = untilDone(steps.beginShutdown, beginTimeoutMs, "beginning shutdown");
  const close = untilDone(steps.finishShutdown, finishTimeoutMs, "finishing shutdown");
  let begun = false;
  let finishing: Promise<void> | null = null;
  let done = false;
  let ending: Promise<void> | null = null;

  const run = async () => {
    try {
      if (!stopped) {
        steps.stopListening();
        stopped = true;
      }
    } finally {
      // Whatever happened above, the bot must not stay in voice recording
      // nothing, and the guild must be free for a new /start. It leaves before
      // anything that takes time: an encoder, the database or an upload.
      if (!finishing) {
        // Takes in what the clips have received before the connection goes.
        finishing = steps.finishActivations();
        try {
          steps.releaseVoice();
        } catch (error) {
          console.error("[session] could not leave voice:", error);
        }
      }
    }
    if (!begun) {
      try {
        // A clip still being registered may be refused once the session is
        // closing, but a database that hangs must not hold that up.
        await within(steps.waitForRegistrations(), beginTimeoutMs, "registering clips").catch(
          (error: unknown) => console.error("[session] closing without waiting:", error),
        );
        await withRetry("beginning shutdown", begin, retryDelaysMs, sleep);
        begun = true;
      } catch (error) {
        // The clips are finalized anyway: their segments are registered, so
        // the session can still be closed around them.
        await finishing;
        throw new SessionShutdownIncompleteError(error);
      }
    }
    await finishing;

    // An upload retries for longer than the finalize deadline, so it gets
    // more time here. One still running after that keeps its file and carries
    // on: its clip stays `recording`, so the transcript waits for it.
    const limit = createSaveLimit(saveLimits);
    try {
      await unlessAborted(steps.waitForUploads(limit.saved), limit.signal);
      // Give clips whose upload failed during the session another chance
      // before the session closes on them. The session must not close while
      // the database hasn't heard of one of its clips: the transcript would be
      // made without it.
      let clipsSaved = false;
      const finish = async () => {
        if (!clipsSaved) {
          await withinLimit(steps.saveLeftoverClips(limit), limit.signal, finishTimeoutMs);
          clipsSaved = true;
          limit.stop();
        }
        await close();
      };
      await withRetry("finishing shutdown", finish, retryDelaysMs, sleep).catch(
        (error: unknown) => {
          throw new SessionShutdownIncompleteError(error);
        },
      );
    } finally {
      limit.stop();
      // A clean-up failure must not hide why the shutdown failed.
      await within(steps.removeSavedClips(), finishTimeoutMs, "removing saved clips").catch(
        (error: unknown) => console.error("[session] could not remove saved clips:", error),
      );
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
