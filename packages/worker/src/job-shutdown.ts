import type { ActiveJob } from "@rainbot/db";

// The jobs this worker's handlers are running, with the attempt each holds, so
// a shutdown can hand them back to the queue (see releaseActiveJobs).
export class ActiveJobs {
  readonly #jobs = new Map<string, ActiveJob>();

  async run<T>(name: string, job: { id: string; retryCount: number }, handler: () => Promise<T>) {
    const key = `${name}:${job.id}`;
    this.#jobs.set(key, { name, id: job.id, retryCount: job.retryCount });
    try {
      return await handler();
    } finally {
      this.#jobs.delete(key);
    }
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
}

function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise.then(() => {}), deadline]).finally(() => clearTimeout(timer));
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
    try {
      const count = await deps.releaseActiveJobs(remaining);
      console.log(`[worker] released ${count} unfinished job(s) without spending an attempt`);
    } catch (error) {
      console.error("[worker] could not release unfinished jobs:", error);
    }
  };

  await releaseRemaining();
  await within(drained, deps.settleMs);
  await releaseRemaining();
  await deps.stop();
}
