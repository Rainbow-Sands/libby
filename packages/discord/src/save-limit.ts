// How long to wait for clips to be saved. Storage that hangs must not hold a
// session `closing` (which also refuses the next /start) or keep recovery from
// rejoining voice, while storage that is only slow gets time to finish: every
// saved clip restarts the idle limit, up to the overall one.
export interface SaveLimits {
  // Without a clip saved. Longer than one clip's retries of a storage that
  // answers with errors (about a minute).
  idleMs: number;
  // In all, however well it goes.
  maxMs: number;
}

export const SAVE_LIMITS: SaveLimits = { idleMs: 90_000, maxMs: 300_000 };

export interface SaveLimit {
  // Aborted once it is time to stop waiting. The uploads themselves carry on.
  signal: AbortSignal;
  // Tells the limit a clip was saved.
  saved: () => void;
  // Call when done waiting; it never aborts after that.
  stop: () => void;
}

export function createSaveLimit({ idleMs, maxMs }: SaveLimits = SAVE_LIMITS): SaveLimit {
  const controller = new AbortController();
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
  };
  const expire = () => {
    stop();
    console.error("[session] clips are still being saved, carrying on without waiting for them");
    controller.abort();
  };
  let idleTimer = setTimeout(expire, idleMs);
  const maxTimer = setTimeout(expire, maxMs);
  return {
    signal: controller.signal,
    saved: () => {
      if (stopped) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(expire, idleMs);
    },
    stop,
  };
}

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
