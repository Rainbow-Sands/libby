import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import type { AiWaitReason } from "./domain.ts";
import { JOB_QUEUES, startJobQueue } from "./jobs.ts";
import { waitProcessingRun } from "./processing-runs.ts";
import { listSessionProblems } from "./session-problems.ts";
import { saveSpeakerAssignments, waitSpeakerDetection } from "./speakers.ts";
import { getCampaignDetail, getSessionDetail, getSessionProgress } from "./queries.ts";
import { recordRecordingHeartbeat, registerRecordingSegment } from "./recording.ts";
import { deleteSession } from "./session-deletion.ts";
import { restartStuckRun, stopLostRecording } from "./stuck-runs.ts";
import { clipRef, takeRunJob } from "./testing/fixtures.ts";
import { failTrackSplit } from "./tracks.ts";
import {
  completeSegmentTranscription,
  failSegmentTranscription,
  getFailedSessionClips,
  waitSegmentTranscription,
} from "./transcription.ts";
import {
  finishClosingSession,
  getAudioSegmentsForRecovery,
  getRecordingStoppedAt,
  markSegmentDiscarded,
  markSegmentReady,
  removeRecordedSegments,
  registerLateSegments,
} from "./recording.ts";

// The stuck-run retries against a real Postgres (`pnpm test:db`), since they
// hinge on row locks, timestamps and pg-boss's own job table.
const campaignId = randomUUID();
const minutes = (count: number) => count / 60;
const hoursAgo = (hours: number) => sql`now() - make_interval(secs => ${hours * 3600})`;

async function seedRun(options: {
  sessionStatus: string;
  runStatus: string;
  startedHoursAgo: number;
  updatedHoursAgo: number;
  heartbeatHoursAgo?: number;
  clips?: {
    audio: string;
    transcription: string | null;
    updatedHoursAgo: number;
    createdHoursAgo?: number;
  }[];
}) {
  const sessionId = randomUUID().slice(0, 30);
  const runId = randomUUID();
  await db.execute(sql`
    insert into sessions (id, campaign_id, channel_id, session_dir, active_run_id, status,
      started_at, last_heartbeat_at)
    values (${sessionId}, ${campaignId}, '1', '/tmp', ${runId}, ${options.sessionStatus},
      ${hoursAgo(options.startedHoursAgo)},
      ${options.heartbeatHoursAgo === undefined ? null : hoursAgo(options.heartbeatHoursAgo)})`);
  await db.execute(sql`
    insert into processing_runs (id, session_id, kind, status, updated_at)
    values (${runId}, ${sessionId}, 'recording', ${options.runStatus},
      ${hoursAgo(options.updatedHoursAgo)})`);
  for (const [index, clip] of (options.clips ?? []).entries()) {
    await db.execute(sql`
      insert into session_segments (session_id, segment_id, audio_object_key, recorded_at,
        ended_at, user_id, audio_status, transcription_run_id, transcription_status,
        transcription_job_id, updated_at, created_at)
      values (${sessionId}, ${`clip-${index}`}, ${`k/${index}`}, '2026-12-17T20:00:00Z',
        '2026-12-17T20:00:05Z', '1', ${clip.audio}, ${runId}, ${clip.transcription},
        ${randomUUID()}, ${hoursAgo(clip.updatedHoursAgo)},
        ${hoursAgo(clip.createdHoursAgo ?? clip.updatedHoursAgo)})`);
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

// Of those that haven't ended.
const liveJobStates = async (runId: string) =>
  (await runJobs(runId)).map((job) => job.state).filter((state) => state !== "completed");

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

const updatedAt = async (runId: string) =>
  (
    await row<{ at: number }>(
      sql`select (extract(epoch from updated_at) * 1000)::float8 as at from processing_runs where id = ${runId}`,
    )
  ).at;

// What the run waits for, since when (in ms, the give-up clock) and why.
const waitOf = (runId: string) =>
  row<{ waiting_for: string | null; since: number | null; error: string | null }>(
    sql`select waiting_for, (extract(epoch from waiting_since) * 1000)::float8 as since, error
      from processing_runs where id = ${runId}`,
  );

// A run held at `status` the way the worker holds it: the wait recorded and a
// delayed job queued to wake it (a clip's, while transcribing). Then its last
// change is put three hours back and its hold eight days back.
async function heldRun(status: "detecting" | "transcribing" | "recapping", reason: AiWaitReason) {
  const seeded = await seedRun({
    sessionStatus: status === "recapping" ? "summarizing" : status,
    runStatus: status,
    startedHoursAgo: 6,
    updatedHoursAgo: 3,
    clips:
      status === "transcribing"
        ? [{ audio: "ready", transcription: "pending", updatedHoursAgo: 3 }]
        : [],
  });
  const { sessionId, runId } = seeded;
  if (status === "detecting") {
    await waitSpeakerDetection(
      { sessionId, runId },
      await takeRunJob(JOB_QUEUES.detectSpeakers, runId),
      reason,
      "held",
      300,
    );
  } else if (status === "recapping") {
    await waitProcessingRun(
      runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, runId),
      reason,
      "held",
      300,
    );
  } else {
    const boss = await startJobQueue();
    await boss.send(
      JOB_QUEUES.transcribeSegment,
      { jobId: randomUUID(), sessionId, runId, segmentId: "clip-0" },
      { startAfter: 300 },
    );
    await db.execute(
      sql`update processing_runs set waiting_for = ${reason}, waiting_since = now(), error = 'held'
        where id = ${runId}`,
    );
  }
  await db.execute(
    sql`update processing_runs set updated_at = ${hoursAgo(3)},
      waiting_since = now() - interval '8 days' where id = ${runId}`,
  );
  return seeded;
}

// The run's jobs end without moving it on: a worker that died during the
// released attempt, or a job pg-boss no longer has.
async function loseJobs(runId: string) {
  await db.execute(
    sql`update pgboss.job set state = 'failed', completed_on = now() where data->>'runId' = ${runId}`,
  );
}

function unregisteredClip(segmentId: string, minutesFromNow: number) {
  return {
    segmentId,
    audioObjectKey: `audio/${segmentId}.ogg`,
    timestamp: new Date(Date.now() + minutesFromNow * 60_000).toISOString(),
    userId: "user-1",
  };
}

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

  // A held run carries on by itself, from the delayed job that wakes it:
  // once the settings are fixed, once a provider Libby can't reach answers
  // its probe (worker outage.ts), or once a busy provider has room (worker
  // busy.ts). While that job is alive it is never stuck, however long ago it
  // last changed, and never restarted.
  it.each([
    ["transcribing", "transcription_refused"],
    ["transcribing", "transcription_unreachable"],
    ["transcribing", "transcription_busy"],
    ["recapping", "recaps_unreachable"],
    ["recapping", "recaps_busy"],
    ["recapping", "recaps_no_model"],
  ] as const)("leaves a %s run held for %s alone while its job waits", async (status, reason) => {
    const { runId } = await heldRun(status, reason);
    expect(await listed(runId)).toBe(false);
    expect(await restartStuckRun(runId, await updatedAt(runId))).toEqual({ kind: "live-job" });
    expect(await liveJobStates(runId)).toEqual(["created"]);
  });

  // A held run whose job was lost has nothing left to wake it: it is stuck
  // like any other, and a restart keeps its wait, so the session page still
  // says why it is held and the worker's give-up clock keeps counting from
  // the first hold.
  it.each([
    ["transcribing", "transcription_refused"],
    ["transcribing", "transcription_busy"],
    ["recapping", "recaps_unreachable"],
    ["recapping", "recaps_no_model"],
  ] as const)(
    "lists a %s run held for %s whose job was lost, and restarts it",
    async (status, reason) => {
      const { runId } = await heldRun(status, reason);
      const wait = await waitOf(runId);
      await loseJobs(runId);
      const problem = (await listSessionProblems()).find((p) => p.runId === runId);
      expect(problem).toMatchObject({ kind: "stuck", step: status });
      expect(await restartStuckRun(runId, problem!.at.getTime())).toEqual({
        kind: "restarted",
        step: status,
      });
      expect(await waitOf(runId)).toEqual(wait);
      expect(
        (await runJobs(runId)).filter((job) => job.state === "created").map((job) => job.name),
      ).toEqual([
        status === "transcribing" ? JOB_QUEUES.transcribeSegment : JOB_QUEUES.advanceProcessingRun,
      ]);
      expect(await listed(runId)).toBe(false);
    },
  );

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

    const reasons = [
      "diarization_no_model",
      "diarization_unsupported",
      "diarization_refused",
      "diarization_unreachable",
      "diarization_busy",
    ] as const;

    it.each(reasons)("leaves detection held for %s alone while its job waits", async (reason) => {
      const { runId } = await heldRun("detecting", reason);
      expect(await listed(runId)).toBe(false);
      expect(await restartStuckRun(runId, await updatedAt(runId))).toEqual({ kind: "live-job" });
      expect(await liveJobStates(runId)).toEqual(["created"]);
    });

    // Held once (the settings, an outage or a busy provider), then its job
    // lost, for instance by a worker that died during the released attempt:
    // nothing would ever wake it.
    it.each(reasons)(
      "lists detection held for %s whose job was lost, and restarts it",
      async (reason) => {
        const { sessionId, runId } = await heldRun("detecting", reason);
        const wait = await waitOf(runId);
        await loseJobs(runId);
        const problem = (await listSessionProblems()).find((p) => p.runId === runId);
        expect(problem).toMatchObject({ kind: "stuck", step: "detecting" });
        expect(await restartStuckRun(runId, problem!.at.getTime())).toEqual({
          kind: "restarted",
          step: "detecting",
        });
        expect(await waitOf(runId)).toEqual(wait);
        const queued = await db.execute<{ name: string; data: unknown }>(
          sql`select name, data from pgboss.job
            where data->>'runId' = ${runId} and state = 'created'`,
        );
        expect(queued).toEqual([{ name: JOB_QUEUES.detectSpeakers, data: { sessionId, runId } }]);
        expect(await listed(runId)).toBe(false);
      },
    );

    // The restarted job meets the same answer: the wait goes on from where
    // it was. It is not a new wait, so the worker logs nothing again and
    // the session page never stops showing the hold, and the give-up clock
    // still reads the first hold's time.
    it("keeps the first hold's time when the restarted detection is held again", async () => {
      const { sessionId, runId } = await heldRun("detecting", "diarization_busy");
      const wait = await waitOf(runId);
      await loseJobs(runId);
      await restartStuckRun(runId, await stuckAt(runId));
      expect(
        await waitSpeakerDetection(
          { sessionId, runId },
          await takeRunJob(JOB_QUEUES.detectSpeakers, runId),
          "diarization_busy",
          "429 Too Many Requests",
          180,
        ),
      ).toBe("continued");
      expect(await waitOf(runId)).toEqual({ ...wait, error: "429 Too Many Requests" });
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

  it("still saves a clip the bot sends after it was stopped, as one to transcribe later", async () => {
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

    // Until something has looked for its audio, nothing says it is lost.
    expect(
      await row(sql`select error from session_segments
        where session_id = ${sessionId} and segment_id = 'clip-1'`),
    ).toEqual({ error: "This clip's audio isn't saved yet" });
    expect(await getFailedSessionClips(sessionId)).toMatchObject({ unsaved: 1, gone: 0 });

    // The bot comes back (a network partition heals) and finishes its clip.
    expect(await markSegmentReady(sessionId, runId, "clip-1")).toBe("saved");

    const clip = await row<{ audio: string; transcription: string; error: string }>(
      sql`select audio_status as audio, transcription_status as transcription, error
        from session_segments where session_id = ${sessionId} and segment_id = 'clip-1'`,
    );
    expect(clip).toEqual({
      audio: "ready",
      transcription: "failed",
      error:
        "This clip reached Libby after the transcript was made. Libby saved its audio, so it isn't lost.",
    });
    const orphans = await row<{ count: number }>(
      sql`select count(*)::int as count from orphaned_objects`,
    );
    expect(orphans.count).toBe(0);
  });

  it("keeps clips recorded after the last registered one, up to the moment it was stopped", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 3,
      updatedHoursAgo: 1,
      clips: [{ audio: "ready", transcription: "completed", updatedHoursAgo: 1 }],
    });
    // The session's end is long before this clip, which the bot couldn't
    // register before an admin stopped the session.
    const during = unregisteredClip("during-outage", -50);
    const justAfter = unregisteredClip("after-stop", 0.05);
    expect(await getRecordingStoppedAt(sessionId)).toBeNull();
    expect(await stopLostRecording(runId)).toEqual({ kind: "stopped" });
    const stoppedAt = await getRecordingStoppedAt(sessionId);
    expect(Math.abs(stoppedAt!.getTime() - Date.now())).toBeLessThan(5_000);

    expect(await registerLateSegments(sessionId, runId, [during, justAfter])).toEqual({
      refused: ["after-stop"],
      unusable: [],
    });
    expect(await markSegmentReady(sessionId, runId, "during-outage")).toBe("saved");
  });

  it("ends a clip that ran past the stop at the stop, and no other", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 3,
      updatedHoursAgo: 1,
      clips: [{ audio: "ready", transcription: "pending", updatedHoursAgo: 1 }],
    });
    const past = { ...unregisteredClip("past", -5), endedAt: unregisteredClip("", 5).timestamp };
    const before = { ...unregisteredClip("before", -9), endedAt: past.timestamp };
    const unknown = unregisteredClip("unknown", -5);
    await stopLostRecording(runId);
    await registerLateSegments(sessionId, runId, [past, before, unknown]);

    const stoppedAt = await getRecordingStoppedAt(sessionId);
    const clips = await getAudioSegmentsForRecovery(sessionId);
    const ends = Object.fromEntries(clips.map((clip) => [clip.segmentId, clip.endedAt]));
    expect(ends).toMatchObject({ past: stoppedAt!.toISOString(), before: before.endedAt });
    expect(ends.unknown).toBeUndefined();
  });

  it("goes on to the recap when the last clip it awaited is discarded", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 3,
      updatedHoursAgo: 1,
      clips: [
        { audio: "ready", transcription: "completed", updatedHoursAgo: 1 },
        { audio: "recording", transcription: null, updatedHoursAgo: 1 },
      ],
    });
    await db.execute(sql`update processing_runs set status = 'transcribing' where id = ${runId}`);
    await markSegmentDiscarded(sessionId, runId, "clip-1", "nothing before the stop");
    expect(
      await row<{ status: string }>(sql`select status from processing_runs where id = ${runId}`),
    ).toEqual({ status: "aggregating" });
  });

  it("transcribes a clip the bot sends after it was stopped while others still are", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 30,
      updatedHoursAgo: 30,
      clips: [
        { audio: "ready", transcription: "pending", updatedHoursAgo: 28 },
        { audio: "recording", transcription: null, updatedHoursAgo: 28 },
      ],
    });
    expect(await stopLostRecording(runId)).toEqual({ kind: "stopped" });
    expect(
      (await row<{ status: string }>(sql`select status from processing_runs where id = ${runId}`))
        .status,
    ).toBe("transcribing");

    expect(await markSegmentReady(sessionId, runId, "clip-1")).toBe("queued");

    const clip = await row<{ audio: string; transcription: string; job: string }>(
      sql`select audio_status as audio, transcription_status as transcription,
          transcription_job_id::text as job
        from session_segments where session_id = ${sessionId} and segment_id = 'clip-1'`,
    );
    expect(clip).toMatchObject({ audio: "ready", transcription: "pending" });
    const [job] = await db.execute<{ id: string }>(
      sql`select id::text from pgboss.job where name = 'transcribe-segment' and data->>'segmentId' = 'clip-1'`,
    );
    expect(job?.id).toBe(clip.job);
  });

  it("never deadlocks with a late clip while restarting a stuck run", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "transcribing",
      runStatus: "transcribing",
      startedHoursAgo: 5,
      updatedHoursAgo: 3,
      clips: [
        { audio: "ready", transcription: "completed", updatedHoursAgo: 3 },
        { audio: "recording", transcription: null, updatedHoursAgo: 3 },
      ],
    });
    const lastProgress = await stuckAt(runId);
    // Another late clip holds the session (key share) while the restart and
    // this late clip both start.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from sessions where id = ${sessionId} for key share`);
      held();
      await released;
    });
    await holding;
    const restart = restartStuckRun(runId, lastProgress);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const late = markSegmentReady(sessionId, runId, "clip-1");
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await holder;

    const [restarted, saved] = await Promise.all([restart, late]);
    // The restart takes the run first and makes the unsaved clip a gap,
    // which lets the run move on; the late clip then waits on the run and is
    // kept with its audio, to transcribe later.
    expect(restarted).toMatchObject({ kind: "restarted" });
    expect(saved).toBe("saved");
    const clip = await row<{ audio: string; transcription: string }>(
      sql`select audio_status as audio, transcription_status as transcription
        from session_segments where session_id = ${sessionId} and segment_id = 'clip-1'`,
    );
    expect(clip).toEqual({ audio: "ready", transcription: "failed" });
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

  it("leaves a long recording alone while the bot still beats for it", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 20,
      updatedHoursAgo: 20,
      heartbeatHoursAgo: 0,
      clips: [{ audio: "ready", transcription: "completed", updatedHoursAgo: 3 }],
    });
    expect((await listSessionProblems()).map((p) => p.runId)).not.toContain(runId);
    expect(await stopLostRecording(runId)).toEqual({ kind: "still-recording" });
    expect(
      await row<{ status: string }>(sql`select status from sessions where id = ${sessionId}`),
    ).toEqual({ status: "recording" });
  });

  it("stops a recording that stalled within the hour, with no clip or heartbeat", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 1,
      updatedHoursAgo: 1,
    });
    expect(await stuckAt(runId)).toBeLessThan(Date.now() - 59 * 60_000);
    expect(await stopLostRecording(runId)).toEqual({ kind: "stopped" });
    // No clips at all: the barrier fails the run, as a /stop would.
    const session = await row<{ status: string }>(
      sql`select status from sessions where id = ${sessionId}`,
    );
    expect(session.status).not.toBe("recording");
  });

  it("refuses once audio or a heartbeat has arrived since the page listed it", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 3,
      updatedHoursAgo: 3,
      heartbeatHoursAgo: 2,
    });
    await stuckAt(runId);
    expect(await recordRecordingHeartbeat(sessionId, runId)).toBe(true);
    expect(await stopLostRecording(runId)).toEqual({ kind: "still-recording" });
    expect(
      await row<{ status: string }>(sql`select status from sessions where id = ${sessionId}`),
    ).toEqual({ status: "recording" });
  });

  it("saves the voice channel the bot was moved to, only while the session records", async () => {
    const channel = (id: string) =>
      row<{ channel_id: string }>(sql`select channel_id from sessions where id = ${id}`);
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 3,
      updatedHoursAgo: 3,
    });
    await recordRecordingHeartbeat(sessionId, runId, { channelId: "moved-to" });
    expect(await channel(sessionId)).toEqual({ channel_id: "moved-to" });
    await recordRecordingHeartbeat(sessionId, runId);
    expect(await channel(sessionId)).toEqual({ channel_id: "moved-to" });
    expect(
      await recordRecordingHeartbeat(sessionId, "00000000-0000-0000-0000-000000000000", {
        channelId: "x",
      }),
    ).toBe(false);
    expect(await channel(sessionId)).toEqual({ channel_id: "moved-to" });
  });

  it("saves whether the bot is out of voice, which counts only while the session records", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 3,
      updatedHoursAgo: 3,
    });
    const reads = async () => {
      const detail = await getSessionDetail(sessionId);
      const campaign = await getCampaignDetail(detail!.campaignId);
      return [
        detail!.recordingDoubt,
        (await getSessionProgress(sessionId))!.recordingDoubt,
        campaign!.sessions.find(({ id }) => id === sessionId)!.recordingDoubt,
      ];
    };
    await recordRecordingHeartbeat(sessionId, runId, { voiceLostAt: null });
    expect(await reads()).toEqual([null, null, null]);
    await recordRecordingHeartbeat(sessionId, runId, { voiceLostAt: new Date() });
    expect(await reads()).toEqual(["voice_lost", "voice_lost", "voice_lost"]);
    // A beat about something else leaves it.
    await recordRecordingHeartbeat(sessionId, runId, { channelId: "moved-to" });
    expect(await reads()).toEqual(["voice_lost", "voice_lost", "voice_lost"]);
    await db.execute(sql`update sessions set status = 'closing' where id = ${sessionId}`);
    expect(await reads()).toEqual([null, null, null]);
  });

  it("doubts a recording nothing was heard from for 3 minutes, whatever the bot last said", async () => {
    const doubt = async (heartbeat: number | undefined, clip?: number, voiceLost = false) => {
      const { sessionId } = await seedRun({
        sessionStatus: "recording",
        runStatus: "recording",
        startedHoursAgo: minutes(20),
        updatedHoursAgo: minutes(20),
        heartbeatHoursAgo: heartbeat === undefined ? undefined : minutes(heartbeat),
        clips:
          clip === undefined
            ? []
            : [{ audio: "ready", transcription: "completed", updatedHoursAgo: minutes(clip) }],
      });
      if (voiceLost) {
        await db.execute(sql`update sessions set voice_lost_at = now() where id = ${sessionId}`);
      }
      return (await getSessionProgress(sessionId))!.recordingDoubt;
    };
    expect(await doubt(2.5)).toBeNull();
    expect(await doubt(3.5)).toBe("silent");
    expect(await doubt(undefined)).toBe("silent");
    // A new clip reached the database, so the bot did too.
    expect(await doubt(3.5, 1)).toBeNull();
    expect(await doubt(2.5, undefined, true)).toBe("voice_lost");
    expect(await doubt(3.5, undefined, true)).toBe("silent");
  });

  it("reads the evidence again after the lock, so a heartbeat in flight wins", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 3,
      updatedHoursAgo: 3,
      heartbeatHoursAgo: 2,
    });
    // The bot's heartbeat holds the session row while the stop asks for it.
    let commit!: () => void;
    const committed = new Promise<void>((resolve) => (commit = resolve));
    let beating!: () => void;
    const beat = new Promise<void>((resolve) => (beating = resolve));
    const heartbeat = db.transaction(async (tx) => {
      await tx.execute(sql`update sessions set last_heartbeat_at = now() where id = ${sessionId}`);
      beating();
      await committed;
    });
    await beat;
    const stop = stopLostRecording(runId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    commit();
    await heartbeat;
    expect(await stop).toEqual({ kind: "still-recording" });
  });

  it("stops once, refuses the bot's clips and heartbeat afterwards, and a second click changes nothing", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 5,
      updatedHoursAgo: 5,
      heartbeatHoursAgo: 4,
      clips: [
        { audio: "ready", transcription: "completed", updatedHoursAgo: 4 },
        { audio: "ready", transcription: null, updatedHoursAgo: 4 },
      ],
    });
    const [first, second] = await Promise.all([stopLostRecording(runId), stopLostRecording(runId)]);
    expect([first, second].map((r) => r.kind).toSorted()).toEqual(["moved", "stopped"]);
    // The saved clips are processed: the run waits on the clip not yet
    // transcribed, and no clip was failed or queued twice.
    const clips = await db.execute<{ audio_status: string }>(
      sql`select audio_status from session_segments where session_id = ${sessionId} order by segment_id`,
    );
    expect(clips.map((c) => c.audio_status)).toEqual(["ready", "ready"]);
    expect(
      await row<{ status: string }>(sql`select status from processing_runs where id = ${runId}`),
    ).toEqual({ status: "transcribing" });
    expect(
      await row<{ status: string }>(sql`select status from sessions where id = ${sessionId}`),
    ).toEqual({ status: "transcribing" });

    // The bot comes back: its heartbeat is refused (so it ends its side), and
    // so is any new clip.
    expect(await recordRecordingHeartbeat(sessionId, runId)).toBe(false);
    await expect(
      registerRecordingSegment(sessionId, runId, {
        segmentId: "late",
        audioObjectKey: "k/late",
        timestamp: new Date().toISOString(),
        userId: "1",
      }),
    ).rejects.toThrow(/no longer accepting/);
    expect(await stopLostRecording(runId)).toEqual({ kind: "moved" });
  });

  it("refuses a session closing for less than 12 hours", async () => {
    const { runId } = await seedRun({
      sessionStatus: "closing",
      runStatus: "recording",
      startedHoursAgo: 4,
      updatedHoursAgo: 4,
    });
    expect(await stopLostRecording(runId)).toEqual({ kind: "moved" });
  });
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}
const outcomes = (results: PromiseSettledResult<unknown>[]) =>
  results.map((result) =>
    result.status === "rejected"
      ? String(
          (result.reason as { cause?: { message?: string }; message?: string })?.cause?.message ??
            (result.reason as { message?: string })?.message,
        )
      : "ok",
  );

// The session and run lock order (packages/db/AGENTS.md): each case holds one
// side's first lock, starts the other side, then lets the first go on. Every
// pairing that once deadlocked must finish with both sides committed.
describe("session and run lock order (Postgres)", () => {
  beforeEach(async () => {
    await startJobQueue();
    await db.execute(
      sql`insert into campaigns (id, name) values (${campaignId}, 'Lock order tests')`,
    );
  });

  // A transcribing run whose late clip (clip-1) lost its audio.
  const transcribing = () =>
    seedRun({
      sessionStatus: "transcribing",
      runStatus: "transcribing",
      startedHoursAgo: 5,
      updatedHoursAgo: 3,
      clips: [
        { audio: "ready", transcription: "completed", updatedHoursAgo: 3 },
        { audio: "failed", transcription: "failed", updatedHoursAgo: 3 },
      ],
    });

  it("A: a late clip and failRun (the run FOR UPDATE, then the session)", async () => {
    const { sessionId, runId } = await transcribing();
    const go = gate();
    const locked = gate();
    const writer = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for update`);
      locked.open();
      await go.opened;
      await tx.execute(sql`update processing_runs set status = 'failed' where id = ${runId}`);
      await tx.execute(
        sql`update sessions set status = 'failed', active_run_id = null where id = ${sessionId}`,
      );
    });
    await locked.opened;
    const late = markSegmentReady(sessionId, runId, "clip-1");
    await pause(300);
    go.open();
    const results = await Promise.allSettled([writer, late]);
    expect(outcomes(results)).toEqual(["ok", "ok"]);
    // The run failed first, so the clip is kept to transcribe later.
    expect(await late).toBe("saved");
  });

  it("removing several clips, a transcription completing and a clip being saved", async () => {
    const { sessionId, runId } = await transcribing();
    const go = gate();
    const [clipLocked, runLocked] = [gate(), gate()];
    // Completes clip-1: the clip, then the run.
    const completing = db.transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from session_segments where session_id = ${sessionId} and segment_id = 'clip-1' for update`,
      );
      clipLocked.open();
      await go.opened;
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for update`);
    });
    // Saves clip-0: the run, then the clip.
    const saving = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for share`);
      runLocked.open();
      await go.opened;
      await pause(300);
      await tx.execute(
        sql`select 1 from session_segments where session_id = ${sessionId} and segment_id = 'clip-0' for update`,
      );
    });
    await Promise.all([clipLocked.opened, runLocked.opened]);
    const removing = removeRecordedSegments(
      sessionId,
      [clipRef("clip-0"), clipRef("clip-1")],
      "stranger",
    );
    await pause(300);
    go.open();
    const results = await Promise.allSettled([completing, saving, removing]);
    expect(outcomes(results)).toEqual(["ok", "ok", "ok"]);
  });

  it("B: restartStuckRun and failRun", async () => {
    const { sessionId, runId } = await transcribing();
    const go = gate();
    const locked = gate();
    const writer = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for update`);
      locked.open();
      await go.opened;
      await tx.execute(
        sql`update sessions set status = 'failed', active_run_id = null where id = ${sessionId}`,
      );
    });
    await locked.opened;
    const restart = restartStuckRun(runId, 0);
    await pause(300);
    go.open();
    expect(outcomes(await Promise.allSettled([writer, restart]))).toEqual(["ok", "ok"]);
  });

  it("C: stopLostRecording and failRun on a recording run", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 5,
      updatedHoursAgo: 3,
      heartbeatHoursAgo: 3,
      clips: [{ audio: "ready", transcription: "completed", updatedHoursAgo: 3 }],
    });
    const go = gate();
    const locked = gate();
    const writer = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for update`);
      locked.open();
      await go.opened;
      await tx.execute(
        sql`update sessions set title = 'Into the Mirrorways' where id = ${sessionId}`,
      );
    });
    await locked.opened;
    const stop = stopLostRecording(runId);
    await pause(300);
    go.open();
    const results = await Promise.allSettled([writer, stop]);
    expect(outcomes(results)).toEqual(["ok", "ok"]);
    expect(await stop).toEqual({ kind: "stopped" });
  });

  it("D: failRun while a late clip holds the session and the run", async () => {
    const { sessionId, runId } = await transcribing();
    const go = gate();
    const locked = gate();
    const late = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from sessions where id = ${sessionId} for key share`);
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for share`);
      locked.open();
      await go.opened;
    });
    await locked.opened;
    const writer = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for update`);
      await tx.execute(
        sql`update sessions set status = 'failed', active_run_id = null where id = ${sessionId}`,
      );
    });
    await pause(300);
    go.open();
    expect(outcomes(await Promise.allSettled([late, writer]))).toEqual(["ok", "ok"]);
  });

  it("E: a late clip while a run starting holds the session FOR UPDATE", async () => {
    const { sessionId, runId } = await transcribing();
    const go = gate();
    const locked = gate();
    const starting = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from sessions where active_run_id = ${runId} for update`);
      locked.open();
      await go.opened;
      await tx.execute(sql`update processing_runs set updated_at = now() where id = ${runId}`);
    });
    await locked.opened;
    const late = markSegmentReady(sessionId, runId, "clip-1");
    await pause(300);
    go.open();
    const results = await Promise.allSettled([starting, late]);
    expect(outcomes(results)).toEqual(["ok", "ok"]);
    expect(await late).toBe("queued");
  });

  it("F: closing updates the session past a late clip, and its run update waits", async () => {
    const { sessionId, runId } = await transcribing();
    const go = gate();
    const locked = gate();
    const late = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from sessions where id = ${sessionId} for key share`);
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for share`);
      locked.open();
      await go.opened;
    });
    await locked.opened;
    let runUpdated = false;
    const close = db.transaction(async (tx) => {
      await tx.execute(sql`update sessions set status = 'transcribing' where id = ${sessionId}`);
      await tx.execute(sql`update processing_runs set updated_at = now() where id = ${runId}`);
      runUpdated = true;
    });
    await pause(300);
    expect(runUpdated).toBe(false);
    go.open();
    expect(outcomes(await Promise.allSettled([late, close]))).toEqual(["ok", "ok"]);
  });

  it("G: finishClosingSession and stopLostRecording both take the run first", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "closing",
      runStatus: "recording",
      startedHoursAgo: 13,
      updatedHoursAgo: 3,
      clips: [{ audio: "ready", transcription: "completed", updatedHoursAgo: 3 }],
    });
    // Something reading the run holds it, so the stop queues for the run
    // first and the close (the bot back after a hang) queues behind it.
    const go = gate();
    const locked = gate();
    const reader = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for share`);
      locked.open();
      await go.opened;
    });
    await locked.opened;
    const stop = stopLostRecording(runId);
    await pause(150);
    const close = finishClosingSession(sessionId, runId);
    await pause(150);
    go.open();
    const results = await Promise.allSettled([reader, stop, close]);
    expect(outcomes(results)).toEqual(["ok", "ok", "ok"]);
    expect(await stop).toEqual({ kind: "stopped" });
  });

  it("H: a session FOR NO KEY UPDATE holds off the heartbeat and clip registration", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "recording",
      runStatus: "recording",
      startedHoursAgo: 5,
      updatedHoursAgo: 3,
    });
    const go = gate();
    const locked = gate();
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from sessions where id = ${sessionId} for no key update`);
      locked.open();
      await go.opened;
      await tx.execute(sql`update sessions set status = 'transcribing' where id = ${sessionId}`);
    });
    await locked.opened;
    let beatDone = false;
    let registrationDone = false;
    const beat = recordRecordingHeartbeat(sessionId, runId).finally(() => (beatDone = true));
    const registration = registerRecordingSegment(sessionId, runId, {
      segmentId: "new",
      audioObjectKey: "k/new",
      timestamp: "2026-12-17T20:00:00Z",
      userId: "1",
    }).then(
      () => "registered",
      (error: Error) => error.message,
    );
    void registration.finally(() => (registrationDone = true));
    await pause(300);
    expect([beatDone, registrationDone]).toEqual([false, false]);
    go.open();
    await holder;
    // Both see the session no longer recording.
    expect(await beat).toBe(false);
    expect(await registration).toMatch(/no longer accepting/);
  });

  it("J: confirming speakers takes a run that changed before the session again", async () => {
    const { sessionId, runId } = await seedRun({
      sessionStatus: "transcribing",
      runStatus: "transcribing",
      startedHoursAgo: 5,
      updatedHoursAgo: 3,
    });
    const nextRunId = randomUUID();
    await db.execute(sql`insert into processing_runs (id, session_id, kind, status)
      values (${nextRunId}, ${sessionId}, 'retranscription', 'transcribing')`);
    // A writer holding the next run, which then updates the session.
    const nextGo = gate();
    const nextLocked = gate();
    const nextWriter = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${nextRunId} for update`);
      nextLocked.open();
      await nextGo.opened;
      await tx.execute(
        sql`update sessions set title = 'Into the Mirrorways' where id = ${sessionId}`,
      );
    });
    await nextLocked.opened;
    // Something holding the run the confirm reads first.
    const firstGo = gate();
    const firstLocked = gate();
    const firstHolder = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for update`);
      firstLocked.open();
      await firstGo.opened;
    });
    await firstLocked.opened;
    // The session moving to the next run while the confirm waits.
    const moveGo = gate();
    const moveLocked = gate();
    const move = db.transaction(async (tx) => {
      await tx.execute(
        sql`update sessions set active_run_id = ${nextRunId} where id = ${sessionId}`,
      );
      moveLocked.open();
      await moveGo.opened;
    });
    await moveLocked.opened;
    const confirm = saveSpeakerAssignments(sessionId, [], true);
    await pause(200);
    firstGo.open();
    await firstHolder;
    await pause(200);
    moveGo.open();
    await move;
    await pause(300);
    nextGo.open();
    const results = await Promise.allSettled([nextWriter, confirm]);
    expect(outcomes(results)).toEqual(["ok", "ok"]);
  });

  // A failed run with clips a worker is still busy with.
  async function finishing(clips: number, audio = "ready") {
    const seeded = await seedRun({
      sessionStatus: "failed",
      runStatus: "failed",
      startedHoursAgo: 5,
      updatedHoursAgo: 3,
      clips: Array.from({ length: clips }, () => ({
        audio,
        transcription: "processing",
        updatedHoursAgo: 0,
      })),
    });
    await db.execute(sql`update sessions set active_run_id = null where id = ${seeded.sessionId}`);
    const rows = await db.execute<{ segment_id: string; job: string }>(sql`
      select segment_id, transcription_job_id as job from session_segments
      where session_id = ${seeded.sessionId} order by segment_id`);
    return { ...seeded, clips: rows.map((clip) => ({ id: clip.segment_id, job: clip.job })) };
  }

  type Finish = (job: string, runId: string, sessionId: string, clip: string) => Promise<unknown>;
  const finishes: [string, string, Finish][] = [
    ["completes", "ready", (...clip) => completeSegmentTranscription(...clip, null)],
    ["fails", "ready", (...clip) => failSegmentTranscription(...clip, "no")],
    [
      "waits",
      "ready",
      (...clip) => waitSegmentTranscription(...clip, "transcription_no_model", "no", 60),
    ],
    [
      "can't be split",
      "recording",
      (_job, runId, sessionId, segmentId) => failTrackSplit({ sessionId, runId, segmentId }, "no"),
    ],
  ];
  it.each(finishes)("K: deleting a session while a clip of its failed run %s", async (...args) => {
    const [, audio, finish] = args;
    const { sessionId, runId, clips } = await finishing(1, audio);
    const go = gate();
    const locked = gate();
    // As the delete's cascade: the session, its runs, then its clips.
    const deleting = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from sessions where id = ${sessionId} for update`);
      await tx.execute(sql`select 1 from processing_runs where id = ${runId} for update`);
      locked.open();
      await go.opened;
      await tx.execute(sql`delete from sessions where id = ${sessionId}`);
    });
    await locked.opened;
    const saving = finish(clips[0]!.job, runId, sessionId, clips[0]!.id);
    await pause(200);
    go.open();
    expect(outcomes(await Promise.allSettled([deleting, saving]))).toEqual(["ok", "ok"]);
  });

  it("K: deleting a session while many clips of its failed run finish", async () => {
    for (let round = 0; round < 10; round++) {
      const { sessionId, runId, clips } = await finishing(8);
      const saves = clips.map(({ id, job }) =>
        completeSegmentTranscription(job, runId, sessionId, id, null),
      );
      const results = await Promise.allSettled([
        ...saves,
        pause(round).then(() => deleteSession(campaignId, sessionId, "1", [])),
      ]);
      expect(new Set(outcomes(results))).toEqual(new Set(["ok"]));
      expect(await db.execute(sql`select 1 from sessions where id = ${sessionId}`)).toEqual([]);
    }
  });
});
