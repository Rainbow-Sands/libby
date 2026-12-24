import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import {
  completeProcessingRun,
  failProcessingRun,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
} from "./processing-runs.ts";
import {
  beginClosingSession,
  finishClosingSession,
  markSegmentAudioFailed,
  markSegmentReady,
  registerRecordingSegment,
} from "./recording.ts";
import { processingRuns, sessionArtifacts, sessionSegments, sessionSpeakers } from "./schema.ts";
import type { SessionRecap } from "./session-notes.ts";
import { countOpenSessionProblems, listSessionProblems } from "./session-problems.ts";
import {
  artifactWrite,
  clipEnd,
  clipRef,
  recordClip,
  run,
  segment,
  session,
  startRecording,
  transcribeClip,
  transcriptOf,
} from "./testing/fixtures.ts";
import { completeTrackSplit, createTrackUploadSession, failTrackSplit } from "./tracks.ts";
import { TRACK_RECORDING_GONE } from "./unsplit-tracks.ts";
import {
  claimSegmentForTranscription,
  clipAudioNotFound,
  completeSegmentTranscription,
  failSegmentTranscription,
  getAudioSegmentRefs,
  getTranscriptGapSummary,
  hasUnpublishedText,
  listTranscriptsWithoutGaps,
  noteTranscriptGaps,
  startFailedTranscriptionRetry,
  startTranscriptRegeneration,
  takeOverClips,
} from "./transcription.ts";

// A clip is a gap until people can read its words, whatever failed since.
const NOT_FOUND = clipAudioNotFound("clips");

async function claim(sessionId: string, segmentId: string) {
  const clip = await segment(sessionId, segmentId);
  const ids = [clip!.transcriptionJobId!, clip!.transcriptionRunId!, sessionId, segmentId] as const;
  return { ids, claimed: await claimSegmentForTranscription(...ids) };
}

async function giveUp(sessionId: string, segmentId: string, message = "HTTP 500") {
  const { ids } = await claim(sessionId, segmentId);
  await failSegmentTranscription(...ids, message);
}

async function hear(sessionId: string, segmentId: string, text: string | null) {
  const { ids, claimed } = await claim(sessionId, segmentId);
  await completeSegmentTranscription(...ids, text === null ? null : transcriptOf(claimed!, text));
}

// The rest of a run, to its end.
async function publish(sessionId: string, runId: string) {
  expect((await run(runId)).status).toBe("aggregating");
  expect(await storeAggregatedTranscript(runId, artifactWrite("transcript"))).toBe(true);
  await storeRunLedger(runId, artifactWrite("ledger"));
  await storeRunRecap(runId, "recap", {
    version: 1,
    sections: {},
    stats: { durationSeconds: 60, speakers: [] },
  } as unknown as SessionRecap);
  await storeRunTitle(runId, "title");
  await completeProcessingRun(runId);
  expect(await session(sessionId)).toMatchObject({ status: "done", activeRunId: null });
}

// A finished session whose clips 2 and 3 of four are gaps, a minute each.
async function withGaps(message?: string) {
  const recording = await startRecording();
  const { sessionId, runId } = recording;
  for (const minute of [1, 2, 3, 4]) await recordClip(recording, `clip-${minute}`, minute);
  await beginClosingSession(sessionId, runId);
  await finishClosingSession(sessionId, runId);
  await transcribeClip(sessionId, "clip-1");
  await transcribeClip(sessionId, "clip-4");
  await giveUp(sessionId, "clip-2", message);
  await giveUp(sessionId, "clip-3", message);
  await publish(sessionId, runId);
  return { sessionId, runId };
}

// What both pages count, which must agree: all gaps, those that have words by
// now, and their seconds.
async function gaps(sessionId: string) {
  const summary = await getTranscriptGapSummary(sessionId);
  const problems = await listSessionProblems();
  const [listed] = problems.filter(({ kind }) => kind === "partial");
  // The badge finds the same sessions, though it looks for them in its own way.
  expect(listed !== undefined).toBe(summary.clips > 0);
  expect(await countOpenSessionProblems()).toBe(problems.length);
  const { lost, failed, transcribed, seconds } = listed?.gaps ?? {
    lost: 0,
    failed: 0,
    transcribed: 0,
    seconds: 0,
  };
  expect({
    clips: lost + failed + transcribed,
    transcribed,
    seconds: Math.round(seconds),
  }).toEqual({
    clips: summary.clips,
    transcribed: summary.transcribed,
    seconds: Math.round(summary.seconds),
  });
  return { clips: summary.clips, transcribed, seconds: Math.round(seconds) };
}

async function running() {
  const listed = await listSessionProblems();
  return listed.filter(({ kind }) => kind === "partial").map((problem) => problem.running);
}

// As a transcript from before they were noted.
const forget = () => db.update(sessionArtifacts).set({ gapSegmentIds: null });

// Two players' tracks, of which storage didn't have the second.
async function uploadWithoutPip() {
  const { campaignId } = await startRecording();
  const sessionId = "upload-with-late-track";
  const at = new Date("2026-12-01T19:00:00Z");
  const first = await createTrackUploadSession({
    id: sessionId,
    campaignId,
    startedAt: at,
    tracks: ["lyra", "pip"].map((userId, index) => ({
      segmentId: `track-0${index + 1}`,
      audioObjectKey: `audio/track-0${index + 1}.flac`,
      userId,
      username: userId,
    })),
  });
  const cut = (runId: string, track: string) =>
    completeTrackSplit({ sessionId, runId, segmentId: track }, [
      {
        segmentId: `${track}-00001`,
        audioObjectKey: `audio/${track}-00001.ogg`,
        timestamp: at.toISOString(),
        endedAt: new Date(at.getTime() + 60_000).toISOString(),
      },
    ]);
  await cut(first, "track-01");
  await transcribeClip(sessionId, "track-01-00001");
  await failTrackSplit({ sessionId, runId: first, segmentId: "track-02" }, TRACK_RECORDING_GONE);
  return { sessionId, first, cut };
}

describe("the gaps of a published transcript", () => {
  it.each([undefined, NOT_FOUND])("stay when a retry fails as well (%s)", async (message) => {
    const { sessionId } = await withGaps(message);
    const before = await gaps(sessionId);
    expect(before).toMatchObject({ clips: 2, transcribed: 0 });

    const retry = await startFailedTranscriptionRetry(sessionId);
    expect(await gaps(sessionId)).toEqual(before);
    await giveUp(sessionId, "clip-2", message);
    await giveUp(sessionId, "clip-3", message);
    await failProcessingRun(retry, "nothing new");
    expect(await gaps(sessionId)).toEqual(before);
    if (message) {
      expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ notFound: 2 });
    }
  });

  it("stay when a retry got their words but not into the transcript, until one does", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    const retry = await startFailedTranscriptionRetry(sessionId);
    await hear(sessionId, "clip-2", "Run!");
    await hear(sessionId, "clip-3", "Hide!");
    await failProcessingRun(retry, "the model said no");
    expect(await gaps(sessionId)).toEqual({ ...before, transcribed: 2 });

    // Nothing is left to transcribe, and it can be run again all the same.
    const again = await startFailedTranscriptionRetry(sessionId);
    expect(await gaps(sessionId)).toEqual({ ...before, transcribed: 2 });
    await publish(sessionId, again);
    expect(await gaps(sessionId)).toEqual({ clips: 0, transcribed: 0, seconds: 0 });
    await expect(startFailedTranscriptionRetry(sessionId)).rejects.toThrow(
      "no failed transcriptions",
    );
  });

  it("end one by one when a run publishes only some of them", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    const retry = await startFailedTranscriptionRetry(sessionId);
    await hear(sessionId, "clip-2", "Run!");
    await giveUp(sessionId, "clip-3");
    await publish(sessionId, retry);
    expect(await gaps(sessionId)).toEqual({
      clips: 1,
      transcribed: 0,
      seconds: before.seconds / 2,
    });
  });

  it("end when a later run finds that nobody speaks in them, though it failed", async () => {
    const { sessionId } = await withGaps();
    const retry = await startFailedTranscriptionRetry(sessionId);
    await hear(sessionId, "clip-2", null);
    await hear(sessionId, "clip-3", "Hide!");
    await failProcessingRun(retry, "the model said no");
    expect(await gaps(sessionId)).toMatchObject({ clips: 1, transcribed: 1 });
  });

  it("aren't clips that were published and that only a later run lost", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    const broken = await startTranscriptRegeneration(
      sessionId,
      await getAudioSegmentRefs(sessionId),
    );
    expect(await gaps(sessionId)).toEqual(before);
    for (const minute of [1, 2, 3]) await giveUp(sessionId, `clip-${minute}`);
    await hear(sessionId, "clip-4", "Other words");
    await failProcessingRun(broken, "the model said no");
    expect(await gaps(sessionId)).toEqual(before);
  });

  it("are read once from the file of a transcript from before they were noted", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    const retry = await startFailedTranscriptionRetry(sessionId);
    await giveUp(sessionId, "clip-2");
    await giveUp(sessionId, "clip-3");
    await failProcessingRun(retry, "nothing new");
    // As when the version before this one started that run.
    await forget();
    // Judged by its clips alone, it hides them.
    expect(await gaps(sessionId)).toMatchObject({ clips: 0 });
    const [old, ...others] = await listTranscriptsWithoutGaps(10);
    expect(others).toEqual([]);
    expect(await listTranscriptsWithoutGaps(10, old!.id)).toEqual([]);
    await noteTranscriptGaps(old!.id, ["clip-2", "clip-3"]);
    expect(await gaps(sessionId)).toEqual(before);
    expect(await listTranscriptsWithoutGaps(10)).toEqual([]);
  });

  it("include audio that was lost, but not a clip that was thrown away", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    await db
      .update(sessionSegments)
      .set({ audioStatus: "failed" })
      .where(eq(sessionSegments.segmentId, "clip-2"));
    expect(await gaps(sessionId)).toEqual(before);
    await db
      .update(sessionSegments)
      .set({ audioStatus: "discarded" })
      .where(eq(sessionSegments.segmentId, "clip-3"));
    expect(await gaps(sessionId)).toMatchObject({ clips: 1 });
  });

  it("leave out a voice that is not part of the game, and count it again once it is", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    const { userId } = (await segment(sessionId, "clip-2"))!;
    const leaveOut = (ignored: boolean) =>
      db
        .insert(sessionSpeakers)
        .values({
          sessionId,
          label: userId,
          position: 1,
          talkSeconds: 9,
          turns: [],
          samples: [],
          ignored,
        })
        .onConflictDoUpdate({
          target: [sessionSpeakers.sessionId, sessionSpeakers.label],
          set: { ignored },
        });
    await leaveOut(true);
    expect(await gaps(sessionId)).toMatchObject({ clips: 0 });
    await leaveOut(false);
    expect(await gaps(sessionId)).toEqual(before);
  });

  it("stay when a run heard nothing in any clip, which may be the service", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    const broken = await startTranscriptRegeneration(
      sessionId,
      await getAudioSegmentRefs(sessionId),
    );
    for (const minute of [1, 2, 3, 4]) await hear(sessionId, `clip-${minute}`, null);
    await failProcessingRun(broken, "nothing new");
    expect(await gaps(sessionId)).toEqual(before);
  });

  it("include the clips cut from a track after the transcript was made", async () => {
    const { sessionId, first, cut } = await uploadWithoutPip();
    await publish(sessionId, first);
    expect((await getTranscriptGapSummary(sessionId)).goneTracks).toHaveLength(1);

    const retry = await startFailedTranscriptionRetry(sessionId);
    await cut(retry, "track-02");
    expect(await gaps(sessionId)).toEqual({ clips: 1, transcribed: 0, seconds: 60 });
    await hear(sessionId, "track-02-00001", "Over here!");
    await failProcessingRun(retry, "the model said no");
    expect(await gaps(sessionId)).toEqual({ clips: 1, transcribed: 1, seconds: 60 });

    await publish(sessionId, await startFailedTranscriptionRetry(sessionId));
    expect(await listSessionProblems()).toEqual([]);
  });

  it("say that a run is under way for them, and whether it moves", async () => {
    const { sessionId } = await withGaps();
    expect(await running()).toEqual([null]);
    const retry = await startFailedTranscriptionRetry(sessionId);
    expect(await running()).toEqual(["working"]);

    const change = (set: Partial<typeof processingRuns.$inferInsert>) =>
      db.update(processingRuns).set(set).where(eq(processingRuns.id, retry));
    await change({ waitingFor: "transcription_unreachable", waitingSince: new Date() });
    expect(await running()).toEqual(["waiting"]);
    await change({ waitingFor: null, billingWaitingSince: new Date() });
    expect(await running()).toEqual(["waiting"]);
    const hoursAgo = new Date(Date.now() - 5 * 3_600_000);
    await change({ billingWaitingSince: null, updatedAt: hoursAgo });
    await db.update(sessionSegments).set({ updatedAt: hoursAgo });
    expect(await running()).toEqual(["waiting"]);

    await failProcessingRun(retry, "nothing new");
    expect(await running()).toEqual([null]);
  });

  it.each([
    ["is unknown", null],
    ["doesn't name it", []],
  ])("include a clip whose audio was lost when the list %s", async (_list, gapSegmentIds) => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    await recordClip(recording, "clip-1", 1);
    await transcribeClip(sessionId, "clip-1");
    await registerRecordingSegment(sessionId, runId, clipRef("clip-2", 2));
    await markSegmentAudioFailed(sessionId, runId, "clip-2", "disk away", clipEnd(2));
    await beginClosingSession(sessionId, runId);
    await finishClosingSession(sessionId, runId);
    await publish(sessionId, runId);
    await db.update(sessionArtifacts).set({ gapSegmentIds });
    expect(await gaps(sessionId)).toMatchObject({ clips: 1, transcribed: 0 });
  });

  // Its transcription never failed, unlike a lost clip's: only its audio says so.
  it.each([
    ["is unknown", null],
    ["doesn't name it", []],
  ])("include a track that was gone when the list %s", async (_list, gapSegmentIds) => {
    const { sessionId, first } = await uploadWithoutPip();
    await publish(sessionId, first);
    expect((await segment(sessionId, "track-02"))!).toMatchObject({
      audioStatus: "failed",
      transcriptionStatus: null,
    });
    await db.update(sessionArtifacts).set({ gapSegmentIds });
    expect(await listSessionProblems()).toMatchObject([{ kind: "partial", unsplitTracks: 1 }]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("include a clip that was saved too late, until a run has published it", async () => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    await recordClip(recording, "clip-1", 1);
    await transcribeClip(sessionId, "clip-1");
    await registerRecordingSegment(sessionId, runId, clipRef("clip-2", 2));
    await markSegmentAudioFailed(sessionId, runId, "clip-2", "disk away", clipEnd(2));
    await beginClosingSession(sessionId, runId);
    await finishClosingSession(sessionId, runId);
    await publish(sessionId, runId);
    expect(await gaps(sessionId)).toMatchObject({ clips: 1 });

    expect(await markSegmentReady(sessionId, runId, "clip-2")).toBe("saved");
    expect(await gaps(sessionId)).toMatchObject({ clips: 1 });
    const retry = await startFailedTranscriptionRetry(sessionId);
    await hear(sessionId, "clip-2", "Too late?");
    await failProcessingRun(retry, "the model said no");
    expect(await gaps(sessionId)).toMatchObject({ clips: 1, transcribed: 1 });
    await publish(sessionId, await startFailedTranscriptionRetry(sessionId));
    expect(await gaps(sessionId)).toMatchObject({ clips: 0 });
  });

  it("aren't written again by a retry that got nothing, once they are published", async () => {
    const { sessionId } = await withGaps();
    const retry = await startFailedTranscriptionRetry(sessionId);
    await hear(sessionId, "clip-2", "Run!");
    await giveUp(sessionId, "clip-3");
    await publish(sessionId, retry);

    // Clip 3 fails each time: the others' words are in the transcript.
    const again = await startFailedTranscriptionRetry(sessionId);
    await giveUp(sessionId, "clip-3");
    expect(await run(again)).toMatchObject({ status: "failed" });
    expect(await session(sessionId)).toMatchObject({ status: "done", activeRunId: null });
    expect(await hasUnpublishedText(sessionId)).toBe(false);
  });

  it("are published by a retry though another clip fails again", async () => {
    const { sessionId } = await withGaps();
    const retry = await startFailedTranscriptionRetry(sessionId);
    await hear(sessionId, "clip-2", "Run!");
    await giveUp(sessionId, "clip-3");
    await failProcessingRun(retry, "the model said no");
    // Then the service broke: clip 2 only keeps its words.
    const broken = await startTranscriptRegeneration(
      sessionId,
      await getAudioSegmentRefs(sessionId),
    );
    for (const minute of [1, 2, 3, 4]) await giveUp(sessionId, `clip-${minute}`);
    expect((await run(broken)).status).toBe("failed");
    expect(await gaps(sessionId)).toMatchObject({ clips: 2, transcribed: 1 });

    const again = await startFailedTranscriptionRetry(sessionId);
    await giveUp(sessionId, "clip-3");
    await publish(sessionId, again);
    expect(await gaps(sessionId)).toMatchObject({ clips: 1, transcribed: 0 });
  });

  it("don't have a recap written again after a service that answered nothing", async () => {
    const { sessionId } = await withGaps();
    const broken = await startTranscriptRegeneration(
      sessionId,
      await getAudioSegmentRefs(sessionId),
    );
    for (const minute of [1, 2, 3, 4]) await giveUp(sessionId, `clip-${minute}`);
    await failProcessingRun(broken, "nothing new");
    // Clips 1 and 4 kept words that are in the transcript.
    expect(await hasUnpublishedText(sessionId)).toBe(false);
  });

  it("aren't clips that were deleted", async () => {
    const { sessionId } = await withGaps();
    await db.delete(sessionSegments).where(eq(sessionSegments.segmentId, "clip-2"));
    expect(await gaps(sessionId)).toMatchObject({ clips: 1 });
  });

  it("stay the same when an old transcript's file is read, whatever it says", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    await forget();
    const [old] = await listTranscriptsWithoutGaps(10);
    // A file from before gaps were written down, read by two workers at once.
    await Promise.all([noteTranscriptGaps(old!.id, []), noteTranscriptGaps(old!.id, [])]);
    expect(await gaps(sessionId)).toEqual(before);

    // Without gaps now, it has none after it was read, or after a failed run.
    const retry = await startFailedTranscriptionRetry(sessionId);
    await hear(sessionId, "clip-2", "Run!");
    await hear(sessionId, "clip-3", null);
    await publish(sessionId, retry);
    await forget();
    const whole = { clips: 0, transcribed: 0, seconds: 0 };
    expect(await gaps(sessionId)).toEqual(whole);
    for (const { id } of await listTranscriptsWithoutGaps(10)) await noteTranscriptGaps(id, []);
    expect(await gaps(sessionId)).toEqual(whole);
    const again = await startTranscriptRegeneration(
      sessionId,
      await getAudioSegmentRefs(sessionId),
    );
    for (const minute of [1, 2, 3, 4]) await giveUp(sessionId, `clip-${minute}`);
    await failProcessingRun(again, "nothing new");
    expect(await gaps(sessionId)).toEqual(whole);
  });

  it.each(["noted", "from before"])(
    "stay when a retry fails while its clips still wait (%s)",
    async (transcript) => {
      const { sessionId } = await withGaps();
      const before = await gaps(sessionId);
      if (transcript === "from before") await forget();
      const retry = await startFailedTranscriptionRetry(sessionId);
      expect(await gaps(sessionId)).toEqual(before);
      // As when storage stays away for too long.
      await failProcessingRun(retry, "storage gave up");
      expect(await gaps(sessionId)).toEqual(before);
      expect(await countOpenSessionProblems()).toBe(1);

      const again = await startFailedTranscriptionRetry(sessionId);
      await hear(sessionId, "clip-2", "Run!");
      await hear(sessionId, "clip-3", "Hide!");
      await publish(sessionId, again);
      expect(await listSessionProblems()).toEqual([]);
    },
  );

  it.each(["noted", "from before"])(
    "stay when a retry fails while a track still waits to be cut (%s)",
    async (transcript) => {
      const { sessionId, first } = await uploadWithoutPip();
      await publish(sessionId, first);
      if (transcript === "from before") await forget();
      const retry = await startFailedTranscriptionRetry(sessionId);
      await failProcessingRun(retry, "storage gave up");
      expect(await listSessionProblems()).toMatchObject([{ kind: "partial", unsplitTracks: 1 }]);
      expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ clips: 1 });
      await expect(startFailedTranscriptionRetry(sessionId)).resolves.toBeTruthy();
    },
  );

  it("stay when a regeneration of a transcript from before fails", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    await forget();
    const broken = await startTranscriptRegeneration(
      sessionId,
      await getAudioSegmentRefs(sessionId),
    );
    for (const minute of [1, 2, 3, 4]) await giveUp(sessionId, `clip-${minute}`);
    expect((await run(broken)).status).toBe("failed");
    expect(await gaps(sessionId)).toEqual(before);
  });

  it("stay when a run took over the clips of a transcript from before, and a retry fails", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    await forget();
    // As after a change in Who's who.
    const rewrite = crypto.randomUUID();
    await db
      .insert(processingRuns)
      .values({ id: rewrite, sessionId, kind: "retranscription", status: "transcribing" });
    await db.transaction((tx) => takeOverClips(tx, sessionId, rewrite));
    await failProcessingRun(rewrite, "the model said no");
    const retry = await startFailedTranscriptionRetry(sessionId);
    await giveUp(sessionId, "clip-2");
    await giveUp(sessionId, "clip-3");
    await failProcessingRun(retry, "nothing new");
    expect(await gaps(sessionId)).toEqual(before);
  });

  it("are noted only once, however late another worker says what it read", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    await forget();
    const [old] = await listTranscriptsWithoutGaps(10);
    await noteTranscriptGaps(old!.id, ["clip-2", "clip-3"]);
    await noteTranscriptGaps(old!.id, ["clip-1"]);
    expect(await gaps(sessionId)).toEqual(before);
  });

  it("count a clip's kept words as unpublished until its transcript's file is read", async () => {
    const { sessionId } = await withGaps();
    // Better words, which the next, broken run only keeps.
    const refs = await getAudioSegmentRefs(sessionId);
    const better = await startTranscriptRegeneration(sessionId, refs);
    for (const minute of [1, 2, 3, 4]) await hear(sessionId, `clip-${minute}`, "Better words");
    await failProcessingRun(better, "the model said no");
    const broken = await startTranscriptRegeneration(sessionId, refs);
    for (const minute of [1, 2, 3, 4]) await giveUp(sessionId, `clip-${minute}`);
    expect((await run(broken)).status).toBe("failed");
    await db
      .delete(sessionSegments)
      .where(inArray(sessionSegments.segmentId, ["clip-2", "clip-3"]));
    await forget();
    expect(await hasUnpublishedText(sessionId)).toBe(true);
    const [old] = await listTranscriptsWithoutGaps(10);
    await noteTranscriptGaps(old!.id, []);
    expect(await hasUnpublishedText(sessionId)).toBe(false);
  });

  it("aren't noted from clips that a later run has changed: only the file tells", async () => {
    const { sessionId } = await withGaps();
    const before = await gaps(sessionId);
    const first = await startFailedTranscriptionRetry(sessionId);
    await failProcessingRun(first, "storage gave up");
    await forget();
    const second = await startFailedTranscriptionRetry(sessionId);
    await failProcessingRun(second, "storage gave up");
    const [old] = await listTranscriptsWithoutGaps(10);
    await noteTranscriptGaps(old!.id, ["clip-2", "clip-3"]);
    expect(await gaps(sessionId)).toEqual(before);
  });
});
