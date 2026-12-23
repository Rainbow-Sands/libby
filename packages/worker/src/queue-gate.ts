// Stops this worker taking jobs from a queue, and starts it again. A queue's
// workers finish the job they have before they stop, which can take hours, and
// only then does the queue start again: beside its old workers, new ones would
// run more jobs at once than the queue allows.
export class QueueGate {
  readonly #start: () => Promise<void>;
  readonly #stop: () => Promise<void>;
  #open = true;
  #wanted = true;
  #turning = false;

  // `start` registers the queue's workers. `stop` keeps them from fetching at
  // once, and resolves when their jobs are finished.
  constructor(start: () => Promise<void>, stop: () => Promise<void>) {
    this.#start = start;
    this.#stop = stop;
  }

  // Never throws: a turn that failed is tried again by the next call.
  async set(open: boolean): Promise<void> {
    this.#wanted = open;
    if (this.#turning) return;
    this.#turning = true;
    try {
      while (this.#open !== this.#wanted) {
        // Before a start too: one that failed halfway may have left some.
        await this.#stop();
        this.#open = false;
        if (!this.#wanted) continue;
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
