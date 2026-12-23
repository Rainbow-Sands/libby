import type { Job, PgBoss, WorkHandlerFor, WorkOptions } from "pg-boss";

// Runs a queue's jobs in `loops` loops, each looking for the next job as soon
// as it finishes one. Left alone, pg-boss waits up to 30 seconds after a job on
// a queue with `notify`: a notification is only sent when a job is added, so
// jobs that were already waiting wake nobody. (Its burstWhenBatchFull does
// nothing at a batch size of 1.)
//
// Waking the loop from inside its own handler makes it fetch again right
// after. A fetch that finds nothing runs no handler, so the loop then waits as
// usual. Each loop is registered by itself, not with localConcurrency, which
// gives only the first loop's id. boss.offWork(name) stops them all.
export async function workQueue<Data, const Options extends WorkOptions = WorkOptions>(
  boss: Pick<PgBoss, "work" | "notifyWorker">,
  name: string,
  loops: number,
  options: Options & { localConcurrency?: never },
  handler: WorkHandlerFor<Options, Data>,
): Promise<void> {
  const run = handler as (jobs: Job<Data>[]) => Promise<unknown>;
  const startLoop = async () => {
    let id: string | undefined;
    const wakeAndRun = (jobs: Job<Data>[]) => {
      if (id) boss.notifyWorker(id);
      return run(jobs);
    };
    id = await boss.work<Data, unknown, Options>(
      name,
      options,
      wakeAndRun as WorkHandlerFor<Options, Data, unknown>,
    );
  };
  await Promise.all(Array.from({ length: loops }, startLoop));
}
