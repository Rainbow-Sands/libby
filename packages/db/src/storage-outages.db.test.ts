import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { db } from "./client.ts";
import { STORAGE_WAIT_REASON } from "./domain.ts";
import { JOB_QUEUES, startJobQueue, type SplitTrackJob } from "./jobs.ts";
import { getKeptAnswer, keepAnswer, type KeptAnswer } from "./kept-answers.ts";
import {
  completeProcessingRun,
  failProcessingRun,
  storeRunLedger,
  waitProcessingRun,
} from "./processing-runs.ts";
import { listAiSettingsWaits } from "./queries.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import {
  clearProcessingRunWait,
  endStorageHold,
  getStorageHold,
  interruptProcessingRunWait,
  onlyClipHeldForStorage,
} from "./run-waiting.ts";
import { processingRuns, storageOutages } from "./schema.ts";
import type { SessionLedger } from "./session-notes.ts";
import { countOpenSessionProblems, listSessionProblems } from "./session-problems.ts";
import { completeSpeakerDetection, saveSpeakerAssignments, useNewNames } from "./speakers.ts";
import {
  getStorageOutage,
  listStorageOutages,
  listStorageOutagesToCheck,
  recordStorageAnswer,
  recordStorageOutage,
} from "./storage-outages.ts";
import {
  artifactWrite,
  createCampaign,
  jobs,
  recordClip,
  run,
  segment,
  startRecording,
  transcribeClip,
  takeRunJob,
} from "./testing/fixtures.ts";
import { CLIPS, named, namedRoom, SPEAKERS, uploadRoom, writeUp } from "./testing/room-fixtures.ts";
import { completeTrackSplit, createTrackUploadSession, waitTrackSplit } from "./tracks.ts";
import { failSegmentTranscription, waitSegmentTranscription } from "./transcription.ts";
import { waitWorldUpdate } from "./world-store.ts";

const DOWN = "connect ECONNREFUSED";

async function ageOutage(minutes: number) {
  await db.update(storageOutages).set({
    startedAt: sql`(now() at time zone 'UTC') - make_interval(mins => ${minutes})`,
    checkedAt: sql`(now() at time zone 'UTC') - make_interval(mins => ${minutes})`,
  });
}

describe("a storage outage", () => {
  it("begins and ends once, however many workers see it", async () => {
    const began = await Promise.all(
      Array.from({ length: 8 }, () => recordStorageOutage("audio", "read", DOWN, "worker-1")),
    );
    expect(began.toSorted()).toEqual(["began", ...Array(7).fill("goes-on")]);
    const outage = await getStorageOutage("audio", "read");
    expect(outage).toMatchObject({ bucket: "audio", operation: "read", error: DOWN });
    // Reading and writing go apart, and so does the other bucket.
    expect(await getStorageOutage("audio", "write")).toBeNull();
    expect(await getStorageOutage("artifacts", "read")).toBeNull();

    const ended = await Promise.all(
      Array.from({ length: 8 }, () => recordStorageAnswer("audio", "read", "worker-1")),
    );
    expect(ended.filter(Boolean)).toEqual([outage!.startedAt]);
    expect(await listStorageOutages()).toEqual([]);
  });

  it("keeps its start while the workers check it", async () => {
    await recordStorageOutage("audio", "read", DOWN, "worker-1");
    await ageOutage(3);
    const { startedAt } = (await getStorageOutage("audio", "read"))!;
    expect(await recordStorageOutage("audio", "read", "still down", "worker-1")).toBe("goes-on");
    const outage = (await getStorageOutage("audio", "read"))!;
    expect(outage.startedAt).toEqual(startedAt);
    expect(outage.error).toBe("still down");
    expect(Date.now() - outage.checkedAt.getTime()).toBeLessThan(10_000);
  });

  it("says nothing once no worker checks it any more", async () => {
    await recordStorageOutage("audio", "read", DOWN, "worker-1");
    await ageOutage(6);
    expect(await getStorageOutage("audio", "read")).toBeNull();
    expect(await listStorageOutages()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(0);
    // The next worker still finds it, to check and end.
    expect(await listStorageOutagesToCheck()).toHaveLength(1);
    // Down again, or still: it can't know, so it starts from now.
    expect(await recordStorageOutage("audio", "read", DOWN, "worker-1")).toBe("began");
    const { startedAt } = (await getStorageOutage("audio", "read"))!;
    expect(Date.now() - startedAt.getTime()).toBeLessThan(10_000);
  });

  it("isn't begun by a worker that can't reach the storage while another can", async () => {
    await recordStorageOutage("audio", "read", DOWN, "cut-off");
    expect(await recordStorageAnswer("audio", "read", "fine")).toBeInstanceOf(Date);
    for (let check = 0; check < 3; check++) {
      expect(await recordStorageOutage("audio", "read", DOWN, "cut-off")).toBe("others-reach-it");
      expect(await getStorageOutage("audio", "read")).toBeNull();
      // It is still checked, so that the other can go on saying so.
      expect(await listStorageOutagesToCheck()).toHaveLength(1);
      expect(await recordStorageAnswer("audio", "read", "fine")).toBeNull();
    }
    // The other is gone, or can't reach it any more either.
    await db.update(storageOutages).set({
      answeredAt: sql`(now() at time zone 'UTC') - interval '2 minutes'`,
    });
    expect(await recordStorageOutage("audio", "read", DOWN, "cut-off")).toBe("began");
    expect(await getStorageOutage("audio", "read")).not.toBeNull();
  });

  it("begins again at once for the worker that had the last answer itself", async () => {
    await recordStorageOutage("audio", "read", DOWN, "worker-1");
    await recordStorageAnswer("audio", "read", "worker-1");
    expect(await recordStorageOutage("audio", "read", DOWN, "worker-1")).toBe("began");
    // The others then know, whatever they answered before.
    expect(await recordStorageOutage("audio", "read", DOWN, "worker-2")).toBe("goes-on");
  });

  it("keeps the word of the worker that can reach the storage when a flaky one gets an answer", async () => {
    await recordStorageOutage("audio", "read", DOWN, "flaky");
    await recordStorageAnswer("audio", "read", "fine");
    await recordStorageAnswer("audio", "read", "flaky");
    expect(await recordStorageOutage("audio", "read", DOWN, "flaky")).toBe("others-reach-it");
  });

  it("goes by the database's clock, not the worker's", async () => {
    vi.useFakeTimers({ now: Date.now() - 20 * 60_000, toFake: ["Date"] });
    try {
      expect(await recordStorageOutage("audio", "read", DOWN, "slow-clock")).toBe("began");
      expect(await recordStorageOutage("audio", "read", DOWN, "slow-clock")).toBe("goes-on");
    } finally {
      vi.useRealTimers();
    }
    const outage = (await getStorageOutage("audio", "read"))!;
    expect(Math.abs(Date.now() - outage.startedAt.getTime())).toBeLessThan(60_000);
  });

  it("isn't checked any more a while after it ended", async () => {
    await recordStorageOutage("audio", "read", DOWN, "worker-1");
    await recordStorageAnswer("audio", "read", "worker-1");
    await ageOutage(2);
    expect(await listStorageOutagesToCheck()).toEqual([]);
  });
});

async function closedSession() {
  const recording = await startRecording();
  await recordClip(recording, "clip-1");
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
  return recording;
}

const causes = async () => (await listAiSettingsWaits()).map((wait) => wait.cause);

describe("a session held for the storage", () => {
  it("is listed for site admins, and counted once with all it holds up", async () => {
    const first = await closedSession();
    const second = await closedSession();
    for (const { sessionId, runId } of [first, second]) {
      const { transcriptionJobId } = (await segment(sessionId, "clip-1"))!;
      expect(
        await waitSegmentTranscription(
          transcriptionJobId!,
          runId,
          sessionId,
          "clip-1",
          STORAGE_WAIT_REASON,
          DOWN,
          180,
        ),
      ).toBe("began");
    }
    expect(await listSessionProblems()).toEqual([]);
    expect(await causes()).toEqual(["storage-object", "storage-object"]);
    // Storage answers otherwise: each session is its own problem.
    expect(await countOpenSessionProblems()).toBe(2);
    await recordStorageOutage("audio", "read", DOWN, "worker-1");
    await recordStorageOutage("artifacts", "write", DOWN, "worker-1");
    expect(await causes()).toEqual(["storage", "storage"]);
    expect(await countOpenSessionProblems()).toBe(1);

    // It is back, and neither has tried again: nobody has anything to look at.
    await recordStorageAnswer("audio", "read", "worker-1");
    await recordStorageAnswer("artifacts", "write", "worker-1");
    expect(await causes()).toEqual(["storage", "storage"]);
    expect(await countOpenSessionProblems()).toBe(0);
    // One did a while later, and still can't get its clip.
    await db.update(storageOutages).set({
      checkedAt: sql`(now() at time zone 'UTC') - interval '2 minutes'`,
    });
    await waitProcessingRun(
      second.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, second.runId),
      STORAGE_WAIT_REASON,
      DOWN,
      180,
    );
    expect((await causes()).toSorted()).toEqual(["storage", "storage-object"]);
    expect(await countOpenSessionProblems()).toBe(1);

    // The clip is picked up again by the job the hold left.
    await db.execute(sql`update pgboss.job set start_after = now()`);
    await transcribeClip(first.sessionId, "clip-1");
    await clearProcessingRunWait(first.runId);
    expect((await listAiSettingsWaits()).map((wait) => wait.sessionId)).toEqual([second.sessionId]);
  });

  it("stays listed with its outage when the worker dies", async () => {
    const { runId } = await closedSession();
    await recordStorageOutage("audio", "read", DOWN, "worker-1");
    await waitProcessingRun(
      runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, runId),
      STORAGE_WAIT_REASON,
      DOWN,
      180,
    );
    await ageOutage(30);
    expect(await listStorageOutages()).toHaveLength(1);
    expect(await countOpenSessionProblems()).toBe(1);
    // It says nothing to a worker that starts, though.
    expect(await getStorageOutage("audio", "read")).toBeNull();
  });

  it("is one bad file only when nothing else waits for the storage", async () => {
    const hold = async ({ runId, sessionId }: { runId: string; sessionId: string }, clip: string) =>
      waitSegmentTranscription(
        (await segment(sessionId, clip))!.transcriptionJobId!,
        runId,
        sessionId,
        clip,
        STORAGE_WAIT_REASON,
        DOWN,
        180,
      );
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await recordClip(recording, "clip-2");
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    await hold(recording, "clip-1");
    // Its other clip isn't through yet.
    expect(await onlyClipHeldForStorage(recording.runId, "clip-1")).toBe(false);
    await transcribeClip(recording.sessionId, "clip-2");
    expect(await onlyClipHeldForStorage(recording.runId, "clip-1")).toBe(true);

    const other = await closedSession();
    expect(await onlyClipHeldForStorage(recording.runId, "clip-1")).toBe(true);
    await hold(other, "clip-1");
    expect(await onlyClipHeldForStorage(recording.runId, "clip-1")).toBe(false);
    await failProcessingRun(other.runId, "over");
    expect(await onlyClipHeldForStorage(recording.runId, "clip-1")).toBe(true);
    await waitWorldUpdate(other.campaignId, other.sessionId, STORAGE_WAIT_REASON, DOWN);
    expect(await onlyClipHeldForStorage(recording.runId, "clip-1")).toBe(false);
  });

  it("is shown as one bad file while another worker is cut off, once it waited a while", async () => {
    const { sessionId, runId } = await closedSession();
    await recordStorageOutage("audio", "read", DOWN, "cut-off");
    await recordStorageAnswer("audio", "read", "fine");
    await db.update(storageOutages).set({
      endedAt: sql`(now() at time zone 'UTC') - interval '1 hour'`,
    });
    await waitProcessingRun(
      runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, runId),
      STORAGE_WAIT_REASON,
      DOWN,
      20,
    );
    // The other worker has likely done it before anybody could look.
    expect(await causes()).toEqual(["storage"]);
    expect(await countOpenSessionProblems()).toBe(0);
    await db.update(processingRuns).set({
      waitingReasonSince: sql`(now() at time zone 'UTC') - interval '11 minutes'`,
    });
    expect(await listAiSettingsWaits()).toEqual([
      expect.objectContaining({ sessionId, cause: "storage-object" }),
    ]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("counts a world update held for it like a run", async () => {
    const { campaignId, sessionId, runId } = await startRecording();
    await failProcessingRun(runId, "over");
    await db.execute(sql`update sessions set status = 'done', active_run_id = null`);
    await db.execute(sql`delete from processing_runs`);
    const wait = (await waitWorldUpdate(campaignId, sessionId, STORAGE_WAIT_REASON, DOWN))!;
    expect(wait.began).toBe(true);
    expect(wait.reasonSince).toEqual(wait.since);
    expect(await listAiSettingsWaits()).toEqual([
      expect.objectContaining({ sessionId, cause: "storage-object" }),
    ]);
  });

  it("counts its limit from when it began waiting for the storage, not for anything else", async () => {
    const { runId } = await closedSession();
    expect(await getStorageHold(runId)).toBeNull();
    const back = sql`now() - interval '9 days'`;
    await db
      .update(processingRuns)
      .set({
        waitingFor: "transcription_unreachable",
        waitingSince: back,
        waitingReasonSince: back,
      })
      .where(eq(processingRuns.id, runId));
    expect(await getStorageHold(runId)).toBeNull();

    await waitProcessingRun(
      runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, runId),
      STORAGE_WAIT_REASON,
      DOWN,
      180,
    );
    const hold = (await getStorageHold(runId))!;
    expect(hold.recording).toBe(false);
    expect(Date.now() - hold.since.getTime()).toBeLessThan(10_000);
    await waitProcessingRun(
      runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, runId),
      STORAGE_WAIT_REASON,
      DOWN,
      180,
    );
    expect((await getStorageHold(runId))!.since).toEqual(hold.since);

    await interruptProcessingRunWait(runId, "something else");
    expect(await getStorageHold(runId)).toBeNull();
  });

  it("starts the limit again once the storage gave what it waited for, whatever came before", async () => {
    const { runId } = await closedSession();
    const back = sql`now() - interval '3 days'`;
    await db
      .update(processingRuns)
      .set({
        waitingFor: "transcription_unreachable",
        waitingSince: back,
        waitingReasonSince: back,
      })
      .where(eq(processingRuns.id, runId));
    // Not a hold for the storage: it stays.
    await endStorageHold(runId);
    const { waitingSince } = await run(runId);
    expect(await run(runId)).toMatchObject({ waitingFor: "transcription_unreachable" });

    await waitProcessingRun(
      runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, runId),
      STORAGE_WAIT_REASON,
      DOWN,
      180,
    );
    await endStorageHold(runId);
    expect(await run(runId)).toMatchObject({
      waitingFor: null,
      waitingReasonSince: null,
      waitingSince,
      error: null,
    });
  });

  it("leaves nothing of a clip's hold to the steps after it was given up on", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await recordClip(recording, "clip-2", 1);
    await transcribeClip(recording.sessionId, "clip-1");
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    const clip = [recording.runId, recording.sessionId, "clip-2"] as const;
    const first = (await segment(recording.sessionId, "clip-2"))!.transcriptionJobId!;
    await waitSegmentTranscription(first, ...clip, STORAGE_WAIT_REASON, DOWN, 180);
    expect(await getStorageHold(recording.runId)).not.toBeNull();

    const next = (await segment(recording.sessionId, "clip-2"))!.transcriptionJobId!;
    await failSegmentTranscription(next, ...clip, "gave up");
    expect(await run(recording.runId)).toMatchObject({
      status: "aggregating",
      waitingFor: null,
      waitingSince: null,
      waitingReasonSince: null,
    });
  });

  it("knows a recording that is still going", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    const { transcriptionJobId } = (await segment(recording.sessionId, "clip-1"))!;
    await waitSegmentTranscription(
      transcriptionJobId!,
      recording.runId,
      recording.sessionId,
      "clip-1",
      STORAGE_WAIT_REASON,
      DOWN,
      180,
    );
    expect(await getStorageHold(recording.runId)).toMatchObject({ recording: true });
  });
});

function clipOf(segmentId: string) {
  return {
    segmentId,
    audioObjectKey: `audio/${segmentId}.ogg`,
    timestamp: "2026-11-28T23:30:01.000Z",
    endedAt: "2026-11-28T23:30:02.000Z",
  };
}

async function upload() {
  const campaignId = await createCampaign();
  const sessionId = `manual-${randomUUID().slice(0, 8)}`;
  const runId = await createTrackUploadSession({
    id: sessionId,
    campaignId,
    startedAt: new Date("2026-11-28T23:30:00.000Z"),
    tracks: ["lyra", "pip"].map((userId, index) => ({
      segmentId: `track-0${index + 1}`,
      audioObjectKey: `audio/${sessionId}/track-0${index + 1}.flac`,
      userId,
      username: userId,
    })),
  });
  return { runId, job: (segmentId: string) => ({ sessionId, runId, segmentId }) };
}

// Takes a track's job, as a worker does.
async function take(track: SplitTrackJob) {
  const [taken] = await db.execute<{ id: string; retryCount: number }>(
    sql`update pgboss.job set state = 'active', started_on = now(), heartbeat_on = now()
      where name = ${JOB_QUEUES.splitTrack} and state < 'active'
        and data->>'runId' = ${track.runId} and data->>'segmentId' = ${track.segmentId}
      returning id, retry_count as "retryCount"`,
  );
  return taken!;
}

const jobsOf = (track: SplitTrackJob) =>
  db.execute<{ id: string; state: string }>(
    sql`select id, state from pgboss.job where name = ${JOB_QUEUES.splitTrack}
      and data->>'runId' = ${track.runId} and data->>'segmentId' = ${track.segmentId}
      order by created_on`,
  );

describe("a track held for the storage", () => {
  it("waits under a new job, sent once however often it is delivered", async () => {
    const { runId, job } = await upload();
    const track = job("track-01");
    const first = await take(track);
    const waits = await Promise.all([1, 2, 3].map(() => waitTrackSplit(track, first, DOWN, 180)));
    expect(waits.filter(Boolean)).toEqual(["began"]);
    const next = (await jobs(JOB_QUEUES.splitTrack)).at(-1)!;
    expect(next.data).toEqual(track);
    expect(next.startAfter.getTime() - Date.now()).toBeGreaterThan(170_000);
    // A worker that dies here leaves one job: the old one has ended.
    expect(await jobsOf(track)).toEqual([
      { id: first.id, state: "completed" },
      { id: next.id, state: "created" },
    ]);
    expect(await run(runId)).toMatchObject({
      status: "transcribing",
      waitingFor: STORAGE_WAIT_REASON,
      error: DOWN,
    });
    // Held again, it goes on under yet another.
    expect(await waitTrackSplit(track, await take(track), DOWN, 20)).toBe("continued");
    const last = (await jobs(JOB_QUEUES.splitTrack)).at(-1)!;
    expect(last.startAfter.getTime() - Date.now()).toBeLessThanOrEqual(20_000);
    expect((await jobsOf(track)).map(({ state }) => state)).toEqual([
      "completed",
      "completed",
      "created",
    ]);
  });

  it("gets no second job from a worker that had lost it", async () => {
    const { runId, job } = await upload();
    const track = job("track-01");
    const lost = await take(track);
    const boss = await startJobQueue();
    await boss.fail(JOB_QUEUES.splitTrack, lost, { message: "no heartbeat" });
    expect(await waitTrackSplit(track, lost, DOWN, 180)).toBeNull();
    expect(await jobsOf(track)).toEqual([{ id: lost.id, state: "retry" }]);
    // Nor once another worker has it.
    const other = await take(track);
    await db.execute(sql`update pgboss.job set retry_count = 1 where id = ${other.id}::uuid`);
    expect(await waitTrackSplit(track, lost, DOWN, 180)).toBeNull();
    expect(await jobsOf(track)).toEqual([{ id: lost.id, state: "active" }]);
    expect((await run(runId)).waitingFor).toBeNull();
  });

  it("keeps its job when the new one can't be queued", async () => {
    const { runId, job } = await upload();
    const track = job("track-01");
    const taken = await take(track);
    await db.execute(sql`create function pg_temp.die() returns trigger language plpgsql
      as $$ begin raise exception 'worker gone'; end $$`);
    await db.execute(sql`create trigger die before insert on pgboss.job
      for each row execute function pg_temp.die()`);
    try {
      await expect(waitTrackSplit(track, taken, DOWN, 180)).rejects.toMatchObject({
        cause: { message: "worker gone" },
      });
    } finally {
      await db.execute(sql`drop trigger die on pgboss.job`);
    }
    expect(await jobsOf(track)).toEqual([{ id: taken.id, state: "active" }]);
    expect((await run(runId)).waitingFor).toBeNull();
  });

  it("ends the wait once it is cut, and waits no more after that", async () => {
    const { runId, job } = await upload();
    // Nor does cutting a track end a wait for anything else.
    await db.update(processingRuns).set({ waitingFor: "transcription_no_model" });
    expect(await completeTrackSplit(job("track-02"), [])).toBe(true);
    expect((await run(runId)).waitingFor).toBe("transcription_no_model");
    await db.update(processingRuns).set({ waitingFor: null });

    const track = job("track-01");
    expect(await waitTrackSplit(track, await take(track), DOWN, 180)).toBe("began");
    expect(await completeTrackSplit(track, [clipOf("track-01-1")])).toBe(true);
    expect(await run(runId)).toMatchObject({ waitingFor: null, waitingSince: null });
    expect(await waitTrackSplit(track, await take(track), DOWN, 180)).toBeNull();
    expect((await run(runId)).waitingFor).toBeNull();
  });

  it("waits no more once its run is over", async () => {
    const { runId, job } = await upload();
    const track = job("track-01");
    const taken = await take(track);
    await failProcessingRun(runId, "stopped by an admin");
    expect(await waitTrackSplit(track, taken, DOWN, 180)).toBeNull();
    expect(await jobs(JOB_QUEUES.splitTrack)).toHaveLength(2);
  });
});

const kept = async (runId: string) => (await run(runId)).keptAnswer;

describe("an answer kept for the next try", () => {
  const ledger = { events: [] } as unknown as SessionLedger;
  const summary: KeptAnswer = { step: "summarizing", transcriptSha256: "sha-1", ledger };
  const turns: KeptAnswer = {
    step: "detecting",
    turns: [{ speaker: "a", start: 0, end: 4 }],
    embeddings: [["a", [0.5]]],
  };

  it("goes once its step is stored", async () => {
    const { runId } = await namedRoom();
    await keepAnswer(runId, summary);
    expect(await getKeptAnswer(runId, "summarizing")).toEqual(summary);
    expect(await getKeptAnswer(runId, "detecting")).toBeNull();
    await storeRunLedger(runId, artifactWrite("ledger"));
    expect(await kept(runId)).toBeNull();
    // Too late: the run is past that step.
    await keepAnswer(runId, summary);
    expect(await kept(runId)).toBeNull();
  });

  it("goes once the speakers are stored", async () => {
    const room = await uploadRoom();
    await keepAnswer(room.runId, turns);
    expect(await getKeptAnswer(room.runId, "detecting")).toEqual(turns);
    await completeSpeakerDetection(room.sessionId, room.runId, SPEAKERS, CLIPS);
    expect(await kept(room.runId)).toBeNull();
  });

  it("goes with a run that fails", async () => {
    const { runId } = await namedRoom();
    await keepAnswer(runId, summary);
    await failProcessingRun(runId, "stopped");
    expect(await kept(runId)).toBeNull();
  });

  it("is never used after a voice got another name or was left out", async () => {
    const { runId, sessionId } = await namedRoom();
    await keepAnswer(runId, summary);
    await saveSpeakerAssignments(sessionId, named("New"), true);
    expect(await useNewNames(runId)).toBe(true);
    expect(await run(runId)).toMatchObject({ status: "aggregating", keptAnswer: null });
  });

  it("is gone when the run is done", async () => {
    const { runId } = await namedRoom();
    await keepAnswer(runId, summary);
    expect(await writeUp(runId)).toBe(true);
    expect(await completeProcessingRun(runId)).toBe(false);
    expect(await run(runId)).toMatchObject({ status: "done", keptAnswer: null });
  });
});
