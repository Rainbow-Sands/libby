import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES, startJobQueue } from "./jobs.ts";
import { waitProcessingRun } from "./processing-runs.ts";
import { waitSpeakerDetection } from "./speakers.ts";
import { run, startRecording, takeRunJob } from "./testing/fixtures.ts";
import { uploadRoom } from "./testing/room-fixtures.ts";
import { processingRuns } from "./schema.ts";

// A held job hands its work on to a new one. A worker that dies on the way, or that
// had lost its job, must leave the run with exactly one: two at once detect the
// same recording, or pay for the same AI call.
type Attempt = { id: string; retryCount: number };

const jobsOf = (queue: string, runId: string) =>
  db.execute<{ id: string; state: string }>(
    sql`select id, state from pgboss.job where name = ${queue} and data->>'runId' = ${runId}
      order by created_on`,
  );

async function room() {
  const { sessionId, runId } = await uploadRoom();
  return {
    runId,
    hold: (attempt: Attempt) =>
      waitSpeakerDetection(
        { sessionId, runId, slowHolds: 2 },
        attempt,
        "diarization_busy",
        "429",
        60,
      ),
  };
}

async function recap() {
  const { runId } = await startRecording();
  await db.update(processingRuns).set({ status: "summarizing" });
  return {
    runId,
    hold: (attempt: Attempt) => waitProcessingRun(runId, attempt, "recaps_busy", "429", 60, 2),
  };
}

describe.each([
  ["speaker detection", JOB_QUEUES.detectSpeakers, room],
  ["a run", JOB_QUEUES.advanceProcessingRun, recap],
] as const)("%s that is held", (_what, queue, start) => {
  it("ends its job along with queueing the next, however often it is delivered", async () => {
    const { runId, hold } = await start();
    const taken = await takeRunJob(queue, runId);
    await Promise.all([1, 2, 3].map(() => hold(taken)));
    const [old, next, ...more] = await jobsOf(queue, runId);
    expect(old).toEqual({ id: taken.id, state: "completed" });
    expect(next).toMatchObject({ state: "created" });
    expect(more).toEqual([]);
    expect(await run(runId)).toMatchObject({ error: "429", waitingFor: expect.any(String) });
  });

  it("tries again after the delay, knowing how often it was held", async () => {
    const { runId, hold } = await start();
    await hold(await takeRunJob(queue, runId));
    const [next] = await db.execute(sql`
      select extract(epoch from start_after - created_on)::int as delay, data->'slowHolds' as holds
      from pgboss.job where name = ${queue} and data->>'runId' = ${runId} and state = 'created'`);
    expect(next).toEqual({ delay: 60, holds: 2 });
  });

  it("leaves the run to the queue when its worker had lost the job", async () => {
    const { runId, hold } = await start();
    const lost = await takeRunJob(queue, runId);
    await (await startJobQueue()).fail(queue, lost, { message: "no heartbeat" });
    await hold(lost);
    expect(await jobsOf(queue, runId)).toEqual([{ id: lost.id, state: "retry" }]);
    // Another worker works on it now, as another attempt.
    await takeRunJob(queue, runId);
    await db.execute(sql`update pgboss.job set retry_count = 1`);
    await hold(lost);
    expect(await jobsOf(queue, runId)).toEqual([{ id: lost.id, state: "active" }]);
    expect((await run(runId)).waitingFor).toBeNull();
  });

  it("keeps its job when the next can't be queued", async () => {
    const { runId, hold } = await start();
    const taken = await takeRunJob(queue, runId);
    await db.execute(sql`create or replace function pg_temp.die() returns trigger language plpgsql
      as $$ begin raise exception 'worker gone'; end $$`);
    await db.execute(sql`create trigger die before insert on pgboss.job
      for each row execute function pg_temp.die()`);
    try {
      await expect(hold(taken)).rejects.toMatchObject({ cause: { message: "worker gone" } });
    } finally {
      await db.execute(sql`drop trigger die on pgboss.job`);
    }
    expect(await jobsOf(queue, runId)).toEqual([{ id: taken.id, state: "active" }]);
    expect((await run(runId)).waitingFor).toBeNull();
  });
});
