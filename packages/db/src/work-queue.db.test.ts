import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { JOB_QUEUES, startJobQueue, stopJobQueue } from "./jobs.ts";
import { workQueue } from "./work-queue.ts";

afterEach(() => stopJobQueue({ graceful: false }));

const queue = JOB_QUEUES.advanceProcessingRun;

async function addJobs(count: number): Promise<string[]> {
  const boss = await startJobQueue({ worker: true });
  const ids = Array.from({ length: count }, () => randomUUID());
  await boss.insert(
    queue,
    ids.map((id) => ({ id, data: { runId: id } })),
  );
  return ids;
}

// pg-boss alone would take 30 seconds for each job after a loop's first.
describe("workQueue", () => {
  it.each([
    { loops: 1, batchSize: 1 },
    { loops: 2, batchSize: 1 },
    { loops: 1, batchSize: 4 },
  ])(
    "works through waiting jobs without a pause ($loops loops, batches of $batchSize)",
    async ({ loops, batchSize }) => {
      const ids = await addJobs(13);
      const boss = await startJobQueue({ worker: true });
      const done: string[] = [];
      let running = 0;
      let most = 0;

      await workQueue<{ runId: string }>(boss, queue, loops, { batchSize }, async (jobs) => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        done.push(...jobs.map((job) => job.id));
        running--;
      });

      await expect.poll(() => done.length, { timeout: 10_000 }).toBe(ids.length);
      expect(done.toSorted()).toEqual(ids.toSorted());
      expect(most).toBe(loops);
    },
  );

  it("goes on after a job that fails, and stops every loop", async () => {
    const ids = await addJobs(8);
    const boss = await startJobQueue({ worker: true });
    const tried: string[] = [];

    await workQueue<{ runId: string }>(boss, queue, 2, {}, async ([job]) => {
      tried.push(job!.id);
      throw new Error("no");
    });

    await expect.poll(() => tried.length, { timeout: 10_000 }).toBe(ids.length);
    await boss.offWork(queue, { wait: true });
    expect(boss.getWipData()).toEqual([]);
    expect(tried.toSorted()).toEqual(ids.toSorted());
  });

  it("stops one loop by its id while the other goes on", async () => {
    const boss = await startJobQueue({ worker: true });
    const first = Promise.withResolvers<void>();
    const done: string[] = [];
    const [long] = await addJobs(1);
    const ids = await workQueue<{ runId: string }>(boss, queue, 2, {}, async ([job]) => {
      if (job!.id === long) await first.promise;
      done.push(job!.id);
    });
    expect(new Set(ids).size).toBe(2);
    await expect.poll(() => boss.getWipData().some(({ count }) => count > 0)).toBe(true);
    const busy = boss.getWipData().find(({ count }) => count > 0)!.id;

    // The one without a job stops at once, the other when its job is done.
    await boss.offWork(queue, { id: ids.find((id) => id !== busy)!, wait: true });
    const stopped = boss.offWork(queue, { id: busy, wait: true });
    const again = await workQueue<{ runId: string }>(boss, queue, 1, {}, async ([job]) => {
      done.push(job!.id);
    });
    const [next] = await addJobs(1);
    await expect.poll(() => done, { timeout: 10_000 }).toEqual([next]);
    first.resolve();
    await stopped;
    expect(done).toEqual([next, long]);
    expect(boss.getWipData().map(({ id }) => id)).toEqual(again);
  });
});
