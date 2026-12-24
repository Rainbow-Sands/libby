import type { ActiveJob } from "@rainbot/db";

// The jobs this worker's handlers are running, with the attempt each holds, so
// a shutdown can hand them back to the queue (see releaseActiveJobs).
export class ActiveJobs {
  readonly #jobs = new Map<string, ActiveJob>();
  // Jobs a shutdown is handing back, so a handler that fails meanwhile knows
  // its attempt was not spent.
  readonly #released = new Set<string>();

  async run<T>(name: string, job: { id: string; retryCount: number }, handler: () => Promise<T>) {
    const key = `${name}:${job.id}`;
    this.#jobs.set(key, { name, id: job.id, retryCount: job.retryCount });
    try {
      return await handler();
    } finally {
      this.#jobs.delete(key);
      this.#released.delete(key);
    }
  }

  markReleased(jobs: ActiveJob[], released = true): void {
    for (const job of jobs) {
      const key = `${job.name}:${job.id}`;
      if (!this.#jobs.has(key)) continue;
      if (released) this.#released.add(key);
      else this.#released.delete(key);
    }
  }

  released(name: string, id: string): boolean {
    return this.#released.has(`${name}:${id}`);
  }

  list(): ActiveJob[] {
    return [...this.#jobs.values()];
  }
}

export interface ShutdownDeps {
  queues: readonly string[];
  active: ActiveJobs;
  // Stops a queue's workers fetching and resolves once their handlers finish
  // and pg-boss has settled their jobs.
  offWork(name: string): Promise<void>;
  releaseActiveJobs(jobs: ActiveJob[]): Promise<number>;
  stop(): Promise<void>;
  drainMs: number;
  settleMs: number;
  // How long the database may take to hear of the released jobs, and pg-boss to
  // close its connections.
  answerMs: number;
}

// Whether it was done in time.
function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  return Promise.race([promise.then(() => true), deadline]).finally(() => clearTimeout(timer));
}

// A deploy or restart must not spend a job's attempts. pg-boss's own graceful
// stop fails whatever is still running after its timeout, and a worker killed
// before then leaves its jobs to expire at their heartbeat; both count as an
// attempt, so a few deploys during a long recap would fail the run. Instead:
// stop fetching, give running handlers a short window to finish (most clips
// do), then release the rest uncounted and stop without waiting.
//
// The stop fails whatever pg-boss still holds, so before it the worker waits
// settleMs more: a handler that returned just before the deadline needs its
// completion written, and a fetch already in flight when fetching stopped can
// still start a handler, which a second pass releases.
//
// A database that went silent answers none of this, and closing a connection to
// it takes for ever, so neither is waited for longer than answerMs. Docker kills
// the worker 30 seconds after asking it to stop. Jobs it couldn't hand back
// lapse, as when it is killed.
export async function drainAndStop(deps: ShutdownDeps): Promise<void> {
  const drained = Promise.allSettled(deps.queues.map((name) => deps.offWork(name)));
  await within(drained, deps.drainMs);

  const released = new Set<string>();
  const releaseRemaining = async () => {
    const remaining = deps.active
      .list()
      .filter((job) => !released.has(`${job.name}:${job.id}:${job.retryCount}`));
    if (remaining.length === 0) return;
    for (const job of remaining) released.add(`${job.name}:${job.id}:${job.retryCount}`);
    deps.active.markReleased(remaining);
    try {
      let count = 0;
      const releasing = deps.releaseActiveJobs(remaining).then((n) => (count = n));
      if (!(await within(releasing, deps.answerMs))) throw new Error("the database didn't answer");
      console.log(`[worker] released ${count} unfinished job(s) without spending an attempt`);
    } catch (error) {
      deps.active.markReleased(remaining, false);
      console.error("[worker] could not release unfinished jobs:", error);
    }
  };

  await releaseRemaining();
  await within(drained, deps.settleMs);
  await releaseRemaining();
  if (!(await within(deps.stop(), deps.answerMs))) {
    console.error("[worker] the job queue didn't close in time, leaving it");
  }
}
