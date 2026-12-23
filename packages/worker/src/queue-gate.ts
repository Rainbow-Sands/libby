// Stops one of this worker's loops on a queue taking jobs, and starts it again.
// A loop finishes the job it has before it stops, which can take hours, and only
// then does it start again: beside the old loop, a new one would run more jobs
// at once than the queue allows.
export class QueueGate {
  readonly #start: () => Promise<void>;
  readonly #stop: () => Promise<void>;
  readonly #shutdown: AbortSignal;
  #open = true;
  #wanted = true;
  #turning = false;

  // `start` registers the loop. `stop` keeps it from fetching at once, and
  // resolves when its job is finished. After `shutdown` it never starts again.
  constructor(start: () => Promise<void>, stop: () => Promise<void>, shutdown: AbortSignal) {
    this.#start = start;
    this.#stop = stop;
    this.#shutdown = shutdown;
  }

  // Never throws: a turn that failed is tried again by the next call.
  async set(open: boolean): Promise<void> {
    this.#wanted = open;
    if (this.#turning) return;
    this.#turning = true;
    try {
      while (this.#open !== this.#wanted && !this.#shutdown.aborted) {
        // Before a start too: one that failed halfway may have left some.
        await this.#stop();
        this.#open = false;
        if (!this.#wanted || this.#shutdown.aborted) continue;
        await this.#start();
        this.#open = true;
      }
    } catch (error) {
      console.error("[worker] could not stop or start taking jobs:", error);
    } finally {
      this.#turning = false;
    }
  }
}

// Starts a queue's loops, each with its own gate: one whose job is done takes the
// next while another's long job still runs. `startLoop` registers one loop and
// returns its id.
export async function startGatedLoops(
  boss: { offWork(name: string, options: { id?: string; wait: boolean }): Promise<void> },
  name: string,
  loops: number,
  startLoop: () => Promise<string[]>,
  shutdown: AbortSignal,
): Promise<QueueGate[]> {
  return Promise.all(
    Array.from({ length: loops }, async () => {
      let [id] = await startLoop();
      return new QueueGate(
        async () => void ([id] = await startLoop()),
        () => boss.offWork(name, { id, wait: true }),
        shutdown,
      );
    }),
  );
}
