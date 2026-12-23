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
});
