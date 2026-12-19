import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES, startJobQueue } from "./jobs.ts";
import { listSessionProblems } from "./session-problems.ts";
import { restartStuckRun, stopLostRecording } from "./stuck-runs.ts";

// The stuck-run retries against a real Postgres (`pnpm test:db`), since they
// hinge on row locks, timestamps and pg-boss's own job table.
const campaignId = randomUUID();
const hoursAgo = (hours: number) => sql`now() - make_interval(hours => ${hours})`;

async function seedRun(options: {
  sessionStatus: string;
  runStatus: string;
  startedHoursAgo: number;
  updatedHoursAgo: number;
  clips?: { audio: string; transcription: string | null; updatedHoursAgo: number }[];
}) {
  const sessionId = randomUUID().slice(0, 30);
  const runId = randomUUID();
  await db.execute(sql`
    insert into sessions (id, campaign_id, channel_id, session_dir, active_run_id, status, started_at)
    values (${sessionId}, ${campaignId}, '1', '/tmp', ${runId}, ${options.sessionStatus},
      ${hoursAgo(options.startedHoursAgo)})`);
  await db.execute(sql`
    insert into processing_runs (id, session_id, kind, status, updated_at)
    values (${runId}, ${sessionId}, 'recording', ${options.runStatus},
      ${hoursAgo(options.updatedHoursAgo)})`);
  for (const [index, clip] of (options.clips ?? []).entries()) {
    await db.execute(sql`
      insert into session_segments (session_id, segment_id, audio_object_key, recorded_at,
        ended_at, user_id, audio_status, transcription_run_id, transcription_status,
        transcription_job_id, updated_at)
      values (${sessionId}, ${`clip-${index}`}, ${`k/${index}`}, '2026-12-17T20:00:00Z',
        '2026-12-17T20:00:05Z', '1', ${clip.audio}, ${runId}, ${clip.transcription},
        ${randomUUID()}, ${hoursAgo(clip.updatedHoursAgo)})`);
  }
  return { sessionId, runId };
}

async function stuckAt(runId: string): Promise<number> {
  const problem = (await listSessionProblems()).find((p) => p.runId === runId);
  if (!problem) throw new Error(`run ${runId} is not listed as stuck`);
  return problem.at.getTime();
}

async function row<T>(query: ReturnType<typeof sql>): Promise<T> {
  const [result] = await db.execute<T & Record<string, unknown>>(query);
  return result as T;
}

async function runJobs(runId: string) {
  return db.execute<{ name: string; state: string }>(
    sql`select name, state from pgboss.job where data->>'runId' = ${runId}`,
  );
}

// A detection job in `state`, as pg-boss leaves it; an active one last
// beat `beatMinutesAgo` minutes ago with a heartbeat of `heartbeatSeconds`
// (60, the queue's, unless told otherwise). Returns the job's id.
async function detectionJob(
  runId: string,
  state: "created" | "retry" | "active" | "completed" | "failed",
  options: { queue?: string; beatMinutesAgo?: number; heartbeatSeconds?: number } = {},
): Promise<string> {
  const boss = await startJobQueue();
  const id = await boss.send(options.queue ?? JOB_QUEUES.detectSpeakers, {
    sessionId: "s",
    runId,
  });
  const beat = sql`now() - make_interval(mins => ${options.beatMinutesAgo ?? 0})`;
  await db.execute(sql`
    update pgboss.job set state = ${state}::pgboss.job_state,
      started_on = case when ${state} = 'created' then null else ${beat} end,
      heartbeat_on = case when ${state} = 'active' then ${beat} else null end,
      heartbeat_seconds = ${options.heartbeatSeconds ?? 60}
    where id = ${id}::uuid`);
  return id!;
}

const listed = async (runId: string) =>
  (await listSessionProblems()).some((p) => p.runId === runId && p.kind === "stuck");

describe("stuck run retries (Postgres)", () => {
  beforeEach(async () => {
    await db.execute(
      sql`insert into campaigns (id, name) values (${campaignId}, 'Stuck run tests')`,
    );
  });

  it("queues a stalled recap step once, and a second click finds the run moved", async () => {
    const { runId } = await seedRun({
      sessionStatus: "summarizing",
      runStatus: "recapping",
      startedHoursAgo: 6,
      updatedHoursAgo: 3,
    });
    const at = await stuckAt(runId);
    expect(await restartStuckRun(runId, at)).toEqual({ kind: "restarted", step: "recapping" });
    expect((await runJobs(runId)).map((job) => job.name)).toEqual([
      JOB_QUEUES.advanceProcessingRun,
    ]);
    // The same form sent again: the run was touched, so it has moved.
    expect(await restartStuckRun(runId, at)).toEqual({ kind: "moved" });
    expect(await runJobs(runId)).toHaveLength(1);
  });

  it("queues a stalled regeneration of a finished session, which stays done", async () => {
    const { runId } = await seedRun({
      sessionStatus: "done",
      runStatus: "summarizing",
      startedHoursAgo: 30,
      updatedHoursAgo: 3,
    });
    const at = await stuckAt(runId);
    expect(await restartStuckRun(runId, at)).toEqual({ kind: "restarted", step: "summarizing" });
    expect((await runJobs(runId)).map((job) => job.name)).toEqual([
      JOB_QUEUES.advanceProcessingRun,
    ]);
  });

  it("refuses while pg-boss still has a live job for the run", async () => {
    const { runId } = await seedRun({
      sessionStatus: "summarizing",
      runStatus: "summarizing",
      startedHoursAgo: 6,
      updatedHoursAgo: 3,
    });
    const boss = await startJobQueue();
    await boss.send(JOB_QUEUES.advanceProcessingRun, { runId }, { startAfter: 3600 });
    const at = await stuckAt(runId);
    expect(await restartStuckRun(runId, at)).toEqual({ kind: "live-job" });
    const run = await row<{ moved: boolean }>(
      sql`select updated_at > now() - interval '1 hour' as moved from processing_runs where id = ${runId}`,
    );
    expect(run.moved).toBe(false);
  });

  it("leaves a run whose job is waiting in the dead-letter queue to that handler", async () => {
    const { runId } = await seedRun({
      sessionStatus: "summarizing",
      runStatus: "titling",
      startedHoursAgo: 6,
      updatedHoursAgo: 3,
    });
    const boss = await startJobQueue();
    await boss.send(JOB_QUEUES.advanceProcessingRunDead, { runId }, { startAfter: 3600 });
    const at = await stuckAt(runId);
    expect(await restartStuckRun(runId, at)).toEqual({ kind: "live-job" });
    expect((await runJobs(runId)).map((job) => job.name)).toEqual([
      JOB_QUEUES.advanceProcessingRunDead,
    ]);
  });

  it("refuses a run whose progress changed since the page loaded", async () => {
    const { runId } = await seedRun({
      sessionStatus: "summarizing",
      runStatus: "titling",
      startedHoursAgo: 6,
      updatedHoursAgo: 3,
    });
    const at = await stuckAt(runId);
    expect(await restartStuckRun(runId, at - 60_000)).toEqual({ kind: "moved" });
    expect(await runJobs(runId)).toHaveLength(0);
  });

  // A held run carries on by itself: once the settings are fixed, once a
  // provider Libby can't reach answers its probe (worker outage.ts), or once
  // a busy provider has room (worker busy.ts). It is never stuck, however
  // long ago it last changed, and never restarted.
  it.each([
    "transcription_refused",
    "transcription_unreachable",
    "recaps_unreachable",
    "transcription_busy",
    "recaps_busy",
  ])("leaves a run held for %s alone", async (reason) => {
    const { runId } = await seedRun({
      sessionStatus: "transcribing",
      runStatus: "transcribing",
      startedHoursAgo: 6,
      updatedHoursAgo: 3,
      clips: [{ audio: "ready", transcription: "pending", updatedHoursAgo: 3 }],
    });
    await db.execute(
      sql`update processing_runs set waiting_for = ${reason}, waiting_since = now() - interval '3 hours'
          where id = ${runId}`,
    );
    expect((await listSessionProblems()).some((p) => p.runId === runId)).toBe(false);
    const at = await row<{ at: number }>(
      sql`select (extract(epoch from updated_at) * 1000)::float8 as at from processing_runs where id = ${runId}`,
    );
    expect(await restartStuckRun(runId, at.at)).toEqual({ kind: "moved" });
    expect(await runJobs(runId)).toHaveLength(0);
  });

  it("refuses a run that is not stuck", async () => {
    const { runId } = await seedRun({
      sessionStatus: "summarizing",
      runStatus: "recapping",
      startedHoursAgo: 6,
      updatedHoursAgo: 0,
    });
    const at = await row<{ at: number }>(
      sql`select (extract(epoch from updated_at) * 1000)::float8 as at from processing_runs where id = ${runId}`,
    );
    expect(await restartStuckRun(runId, at.at)).toEqual({ kind: "moved" });
  });

  it("gives waiting clips new jobs and makes clips that never saved into gaps", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "transcribing",
      runStatus: "transcribing",
      startedHoursAgo: 8,
      updatedHoursAgo: 5,
      clips: [
        { audio: "ready", transcription: "completed", updatedHoursAgo: 4 },
        { audio: "ready", transcription: "processing", updatedHoursAgo: 3 },
        { audio: "recording", transcription: null, updatedHoursAgo: 5 },
      ],
    });
    const before = await row<{ job: string }>(
      sql`select transcription_job_id::text as job from session_segments
        where session_id = ${sessionId} and segment_id = 'clip-1'`,
    );
    const at = await stuckAt(runId);
    expect(await restartStuckRun(runId, at)).toEqual({ kind: "restarted", step: "transcribing" });
    const clips = await db.execute<{
      segment_id: string;
      audio_status: string;
      status: string;
      job: string;
    }>(
      sql`select segment_id, audio_status, transcription_status as status,
          transcription_job_id::text as job
        from session_segments where session_id = ${sessionId} order by segment_id`,
    );
    expect(clips.map((clip) => [clip.audio_status, clip.status])).toEqual([
      ["ready", "completed"],
      ["ready", "pending"],
      ["failed", "failed"],
    ]);
    // The old clip job no longer matches its clip, so it can't run it twice.
    expect(clips[1]!.job).not.toBe(before.job);
    const jobs = await db.execute<{ id: string; name: string }>(
      sql`select id::text as id, name from pgboss.job where data->>'runId' = ${runId}`,
    );
    expect(jobs).toEqual([{ id: clips[1]!.job, name: JOB_QUEUES.transcribeSegment }]);
  });

  it("moves a transcribing run on when its only missing clips never saved", async () => {
    const { runId } = await seedRun({
      sessionStatus: "transcribing",
      runStatus: "transcribing",
      startedHoursAgo: 8,
      updatedHoursAgo: 5,
      clips: [
        { audio: "ready", transcription: "completed", updatedHoursAgo: 4 },
        { audio: "recording", transcription: null, updatedHoursAgo: 5 },
      ],
    });
    expect(await restartStuckRun(runId, await stuckAt(runId))).toMatchObject({
      kind: "restarted",
    });
    const run = await row<{ status: string }>(
      sql`select status from processing_runs where id = ${runId}`,
    );
    expect(run.status).toBe("aggregating");
    expect((await runJobs(runId)).map((job) => job.name)).toEqual([
      JOB_QUEUES.advanceProcessingRun,
    ]);
  });

  // A room recording's speaker detection writes nothing to its run while it
  // works, so it is stuck only once no detection job is left alive.
  describe("speaker detection", () => {
    const detecting = (updatedHoursAgo = 3) =>
      seedRun({
        sessionStatus: "detecting",
        runStatus: "detecting",
        startedHoursAgo: updatedHoursAgo,
        updatedHoursAgo,
      });

    it("is stuck with no job left, and a restart queues one detection job once", async () => {
      const { sessionId, runId } = await detecting();
      // The first job ran and finished without moving the run on.
      await detectionJob(runId, "completed");
      const problem = (await listSessionProblems()).find((p) => p.runId === runId);
      expect(problem).toMatchObject({
        kind: "stuck",
        step: "detecting",
        sessionStatus: "detecting",
      });
      const at = problem!.at.getTime();
      expect(await restartStuckRun(runId, at)).toEqual({ kind: "restarted", step: "detecting" });
      const queued = await db.execute<{ name: string; state: string; data: unknown }>(
        sql`select name, state, data from pgboss.job
          where data->>'runId' = ${runId} and state = 'created'`,
      );
      expect(queued).toEqual([
        { name: JOB_QUEUES.detectSpeakers, state: "created", data: { sessionId, runId } },
      ]);
      // The new job is live, so the run comes off the list, and the same form
      // sent again finds the run touched.
      expect(await listed(runId)).toBe(false);
      expect(await restartStuckRun(runId, at)).toEqual({ kind: "moved" });
      expect(await runJobs(runId)).toHaveLength(2);
    });

    it("is not stuck while its job is queued, retrying, running or about to be failed", async () => {
      const queued = await detecting();
      await detectionJob(queued.runId, "created");
      const retrying = await detecting();
      await detectionJob(retrying.runId, "retry");
      const running = await detecting(6);
      await detectionJob(running.runId, "active", { beatMinutesAgo: 1 });
      // No heartbeat to go by (isLiveJob treats 0 as none): a running job
      // counts as live, in the listing and in the restart alike.
      const unbeating = await detecting();
      await detectionJob(unbeating.runId, "active", { beatMinutesAgo: 30, heartbeatSeconds: 0 });
      const dead = await detecting();
      await detectionJob(dead.runId, "created", { queue: JOB_QUEUES.detectSpeakersDead });
      for (const { runId } of [queued, retrying, running, unbeating, dead]) {
        expect(await listed(runId)).toBe(false);
        const at = await row<{ at: number }>(
          sql`select (extract(epoch from updated_at) * 1000)::float8 as at from processing_runs where id = ${runId}`,
        );
        expect(await restartStuckRun(runId, at.at)).toEqual({ kind: "live-job" });
      }
    });

    it("is stuck when its running job's worker stopped beating, and a restart cancels that job", async () => {
      const { runId } = await detecting();
      const old = await detectionJob(runId, "active", { beatMinutesAgo: 5 });
      const oldDead = await detectionJob(runId, "active", {
        queue: JOB_QUEUES.detectSpeakersDead,
        beatMinutesAgo: 5,
      });
      const finished = await detectionJob(runId, "failed");
      expect(await listed(runId)).toBe(true);
      expect(await restartStuckRun(runId, await stuckAt(runId))).toEqual({
        kind: "restarted",
        step: "detecting",
      });
      const states = await db.execute<{ id: string; name: string; state: string }>(
        sql`select id::text as id, name, state from pgboss.job where data->>'runId' = ${runId}`,
      );
      const stateOf = (id: string) => states.find((job) => job.id === id)?.state;
      // The old jobs can't come back when a worker returns: pg-boss's
      // supervisor only fails active jobs back into 'retry', and a cancelled
      // job is never claimed again. A finished one is left as it was.
      expect(stateOf(old)).toBe("cancelled");
      expect(stateOf(oldDead)).toBe("cancelled");
      expect(stateOf(finished)).toBe("failed");
      expect(states.filter((job) => job.state === "created").map((job) => job.name)).toEqual([
        JOB_QUEUES.detectSpeakers,
      ]);
      const boss = await startJobQueue();
      expect(await boss.fetch(JOB_QUEUES.detectSpeakersDead)).toEqual([]);
      const [next] = await boss.fetch(JOB_QUEUES.detectSpeakers);
      expect(next?.id).not.toBe(old);
    });

    it("is not stuck within two hours of its last change", async () => {
      const { runId } = await detecting(1);
      expect(await listed(runId)).toBe(false);
    });

    it.each([
      "diarization_no_model",
      "diarization_unsupported",
      "diarization_refused",
      "diarization_unreachable",
      "diarization_busy",
    ])("leaves detection held for %s alone", async (reason) => {
      const { runId } = await detecting();
      await db.execute(
        sql`update processing_runs set waiting_for = ${reason}, waiting_since = now() - interval '3 hours'
            where id = ${runId}`,
      );
      expect(await listed(runId)).toBe(false);
      const at = await row<{ at: number }>(
        sql`select (extract(epoch from updated_at) * 1000)::float8 as at from processing_runs where id = ${runId}`,
      );
      expect(await restartStuckRun(runId, at.at)).toEqual({ kind: "moved" });
      expect(await runJobs(runId)).toHaveLength(0);
    });
  });

  it("stops a recording the bot lost and processes what was saved", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 30,
      updatedHoursAgo: 30,
      clips: [
        { audio: "ready", transcription: "completed", updatedHoursAgo: 28 },
        { audio: "recording", transcription: null, updatedHoursAgo: 28 },
      ],
    });
    expect(await stopLostRecording(runId)).toEqual({ kind: "stopped" });
    const session = await row<{ status: string; ended: string }>(
      sql`select status, to_char(ended_at, 'YYYY-MM-DD"T"HH24:MI:SS') as ended
        from sessions where id = ${sessionId}`,
    );
    expect(session).toEqual({ status: "transcribing", ended: "2026-12-17T20:00:05" });
    const run = await row<{ status: string }>(
      sql`select status from processing_runs where id = ${runId}`,
    );
    expect(run.status).toBe("aggregating");
    // A second click finds the session no longer recording.
    expect(await stopLostRecording(runId)).toEqual({ kind: "moved" });
  });

  it("leaves a long recording alone while clips are still arriving", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 13,
      updatedHoursAgo: 13,
      clips: [{ audio: "ready", transcription: "completed", updatedHoursAgo: 0 }],
    });
    expect(await stopLostRecording(runId)).toEqual({ kind: "still-recording" });
    const session = await row<{ status: string }>(
      sql`select status from sessions where id = ${sessionId}`,
    );
    expect(session.status).toBe("recording");
  });

  it("refuses a recording that started less than 12 hours ago", async () => {
    const { runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 4,
      updatedHoursAgo: 4,
    });
    expect(await stopLostRecording(runId)).toEqual({ kind: "moved" });
  });
});
