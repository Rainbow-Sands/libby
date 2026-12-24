export interface FinalizableActivation {
  finish: () => Promise<void>;
  // Force the clip to stop now (kill its encoder). Its finish() promise must
  // settle soon after.
  abort?: () => void;
}

export interface FinishOptions {
  // How long one clip may take to finalize before it is aborted.
  timeoutMs?: number;
  // How long to keep waiting for an aborted clip before giving up on it.
  abortGraceMs?: number;
}

export const FINALIZE_TIMEOUT_MS = 30_000;
export const ABORT_GRACE_MS = 5_000;

function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = promise.then(
    () => true,
    () => true,
  );
  return Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
}

// Start every finalizer before waiting so simultaneous speakers are flushed in
// parallel. A failed or stuck clip must not prevent the remaining clips, or the
// session shutdown, from finishing: a clip still finalizing after the deadline
// is aborted, and one that still hasn't settled after that is given up on.
export async function finishActiveActivations(
  activations: Iterable<FinalizableActivation>,
  { timeoutMs = FINALIZE_TIMEOUT_MS, abortGraceMs = ABORT_GRACE_MS }: FinishOptions = {},
): Promise<void> {
  await Promise.all(
    [...activations].map(async (activation) => {
      let finishing: Promise<void>;
      try {
        finishing = activation.finish();
      } catch {
        return;
      }
      if (await settlesWithin(finishing, timeoutMs)) return;
      console.error(`[session] clip still finalizing after ${timeoutMs}ms, aborting`);
      activation.abort?.();
      if (await settlesWithin(finishing, abortGraceMs)) return;
      console.error(`[session] aborted clip did not settle, continuing shutdown`);
    }),
  );
}

export interface SuspendableSession {
  suspend: () => Promise<void>;
}

export interface ProcessShutdownOptions {
  // The sessions recording when the signal arrives.
  sessions: () => Iterable<SuspendableSession>;
  // Sessions already being ended, which have left voice. One not closed in the
  // database before the process exits would be resumed after the restart.
  endings?: () => Iterable<Promise<unknown>>;
  // Disconnects from Discord once the sessions are suspended.
  disconnect: () => Promise<void> | void;
  exit: (code: number) => void;
  // How long to wait for clips to be finalized and uploaded. Keep it below
  // the container's stop grace period (docker-compose.yml: 60s), after which
  // the process is killed.
  timeoutMs?: number;
  disconnectTimeoutMs?: number;
  now?: () => number;
}

async function suspend(session: SuspendableSession | Promise<unknown>): Promise<void> {
  try {
    await ("suspend" in session ? session.suspend() : session);
  } catch (error) {
    console.error("[shutdown] could not suspend or end session:", error);
  }
}

export const SHUTDOWN_TIMEOUT_MS = 45_000;
export const DISCONNECT_TIMEOUT_MS = 5_000;
// `node --watch` forwards Ctrl-C to the bot, which also gets the terminal's
// own SIGINT: a repeat this soon is the same request, not an impatient one.
export const REPEAT_SIGNAL_MS = 1_000;

// Handles SIGTERM/SIGINT (a deploy, `docker stop`, Ctrl-C), and a client Discord
// won't have back (`failure` says why; the process then exits with 1, to be
// restarted). Each recording
// session stops taking new clips and saves the ones in progress, but stays
// open: startup recovery rejoins its voice channel, so a deploy doesn't end
// the players' session. Sessions attached while this runs (a /start, a
// recovery retry) are suspended too. Whatever isn't saved within the deadline
// keeps its local file, which recovery uploads after the restart. Another
// signal a while later exits at once.
export function createProcessShutdown({
  sessions,
  endings = () => [],
  disconnect,
  exit,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  disconnectTimeoutMs = DISCONNECT_TIMEOUT_MS,
  now = Date.now,
}: ProcessShutdownOptions): (cause: string | { failure: string }) => Promise<void> {
  let running = false;
  let signalledAt: number | null = null;
  return async (cause) => {
    if (typeof cause === "string") {
      if (signalledAt !== null) {
        if (now() - signalledAt < REPEAT_SIGNAL_MS) return;
        console.error(`[shutdown] received ${cause} again, exiting now`);
        exit(1);
        return;
      }
      signalledAt = now();
      console.log(`[shutdown] received ${cause}, saving active clips before exiting`);
    } else if (!running) {
      console.error(`[shutdown] ${cause.failure} Saving active clips before exiting.`);
    }
    // Whatever else happens meanwhile, clips are being saved already.
    if (running) return;
    running = true;

    // Every session stops taking new clips right away, before any waiting.
    // Then sessions that appeared meanwhile get the same, until none are new.
    const suspended = new Set<SuspendableSession | Promise<unknown>>();
    const suspendNew = async (): Promise<void> => {
      const fresh = [...sessions(), ...endings()].filter((session) => !suspended.has(session));
      if (fresh.length === 0) return;
      for (const session of fresh) suspended.add(session);
      await Promise.all(fresh.map(suspend));
      await suspendNew();
    };
    const suspending = suspendNew();
    if (!(await settlesWithin(suspending, timeoutMs))) {
      console.error(
        `[shutdown] clips still saving after ${timeoutMs}ms; recovery saves them after the restart`,
      );
    }

    const disconnecting = Promise.resolve().then(() => disconnect());
    if (!(await settlesWithin(disconnecting, disconnectTimeoutMs))) {
      console.error(`[shutdown] Discord disconnect did not finish, exiting anyway`);
    }
    await disconnecting.catch((error: unknown) =>
      console.error("[shutdown] could not disconnect from Discord:", error),
    );
    exit(typeof cause === "string" ? 0 : 1);
  };
}
