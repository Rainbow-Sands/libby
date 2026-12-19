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
  // Stops a queue's workers fetching and resolves once their handlers finish.
  offWork(name: string): Promise<void>;
  releaseActiveJobs(jobs: ActiveJob[]): Promise<number>;
  stop(): Promise<void>;
  drainMs: number;
}

// A deploy or restart must not spend a job's attempts. pg-boss's own graceful
// stop fails whatever is still running after its timeout, and a worker killed
// before then leaves its jobs to expire at their heartbeat; both count as an
// attempt, so a few deploys during a long recap would fail the run. Instead:
// stop fetching, give running handlers a short window to finish (most clips
// do), then release the rest uncounted and stop without waiting.
export async function drainAndStop(deps: ShutdownDeps): Promise<void> {
  const drained = Promise.allSettled(deps.queues.map((name) => deps.offWork(name)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, deps.drainMs);
  });
  try {
    await Promise.race([drained, deadline]);
  } finally {
    clearTimeout(timer);
  }

  const remaining = deps.active.list();
  if (remaining.length > 0) {
    try {
      const released = await deps.releaseActiveJobs(remaining);
      console.log(`[worker] released ${released} unfinished job(s) without spending an attempt`);
    } catch (error) {
      console.error("[worker] could not release unfinished jobs:", error);
    }
  }
  await deps.stop();
}
