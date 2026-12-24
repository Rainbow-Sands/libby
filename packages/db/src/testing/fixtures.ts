import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { vi } from "vitest";
import type { SessionArtifactWrite } from "../artifacts.ts";
import { db } from "../client.ts";
import { JOB_QUEUES, startJobQueue } from "../jobs.ts";
import { completeSegmentTranscription, claimSegmentForTranscription } from "../transcription.ts";
import {
  createRecordingSession,
  markSegmentReady,
  registerRecordingSegment,
  type AudioSegmentRef,
} from "../recording.ts";
import {
  campaigns,
  processingRuns,
  sessionArtifacts,
  sessionSegments,
  sessions,
} from "../schema.ts";
import type { TranscriptSegment } from "../transcript.ts";

// Builders and readers for the Postgres-backed tests. Rows are written through
// the application's own functions wherever one exists, so a test walks the
// same transitions production does.

export async function createCampaign(): Promise<string> {
  const [row] = await db
    .insert(campaigns)
    .values({ name: "The Mirrorways" })
    .returning({ id: campaigns.id });
  return row!.id;
}

let sessionCount = 0;

export interface RecordingFixture {
  sessionId: string;
  runId: string;
  campaignId: string;
}

export async function startRecording(
  options: { guildId?: string; notificationChannelId?: string } = {},
): Promise<RecordingFixture> {
  const campaignId = await createCampaign();
  const sessionId = `session-${++sessionCount}-${randomUUID().slice(0, 8)}`;
  const runId = await createRecordingSession({
    id: sessionId,
    campaignId,
    channelId: "channel-1",
    sessionDir: `/media/${sessionId}`,
    ...(options.guildId ? { guildId: options.guildId } : {}),
    ...(options.notificationChannelId
      ? { notificationChannelId: options.notificationChannelId }
      : {}),
  });
  return { sessionId, runId, campaignId };
}

export function clipRef(segmentId: string, minute = 0): AudioSegmentRef {
  const timestamp = new Date(Date.UTC(2026, 0, 1, 20, minute)).toISOString();
  return {
    segmentId,
    audioObjectKey: `audio/${segmentId}.ogg`,
    timestamp,
    userId: "user-1",
    username: "Libby",
  };
}

export function clipEnd(minute: number): string {
  return new Date(Date.UTC(2026, 0, 1, 20, minute, 30)).toISOString();
}

export function transcriptOf(ref: AudioSegmentRef, text = `said in ${ref.segmentId}`) {
  return {
    segmentId: ref.segmentId,
    timestamp: ref.timestamp,
    userId: ref.userId,
    username: ref.username,
    text,
    noSpeechProb: 0,
    whisper: null,
  } satisfies TranscriptSegment;
}

// Registers a clip and saves its audio, which queues its transcription.
export async function recordClip(
  recording: RecordingFixture,
  segmentId: string,
  minute = 0,
): Promise<AudioSegmentRef> {
  const ref = clipRef(segmentId, minute);
  await registerRecordingSegment(recording.sessionId, recording.runId, ref);
  await markSegmentReady(recording.sessionId, recording.runId, segmentId, clipEnd(minute));
  return ref;
}

export async function segment(sessionId: string, segmentId: string) {
  const [row] = await db
    .select()
    .from(sessionSegments)
    .where(
      sql`${sessionSegments.sessionId} = ${sessionId} and ${sessionSegments.segmentId} = ${segmentId}`,
    );
  return row;
}

// Claims and completes a clip's queued transcription as the worker would.
// `text` null: Whisper heard nothing in it.
export async function transcribeClip(
  sessionId: string,
  segmentId: string,
  text?: null,
): Promise<void> {
  const row = await segment(sessionId, segmentId);
  if (!row?.transcriptionJobId || !row.transcriptionRunId) throw new Error("clip is not queued");
  const claimed = await claimSegmentForTranscription(
    row.transcriptionJobId,
    row.transcriptionRunId,
    sessionId,
    segmentId,
  );
  if (!claimed) throw new Error(`clip ${segmentId} could not be claimed`);
  await completeSegmentTranscription(
    row.transcriptionJobId,
    row.transcriptionRunId,
    sessionId,
    segmentId,
    text === null ? null : transcriptOf(claimed),
  );
}

// As a re-transcription started before clips kept their text left them: rows
// like these are still in production.
export async function loseTexts(sessionId: string): Promise<void> {
  await db
    .update(sessionSegments)
    .set({ transcript: null, transcribedAt: null })
    .where(eq(sessionSegments.sessionId, sessionId));
}

// As if Whisper had heard nothing in the session's clips.
export async function silenceClips(sessionId: string): Promise<void> {
  await db
    .update(sessionSegments)
    .set({ transcript: null })
    .where(eq(sessionSegments.sessionId, sessionId));
}

export async function run(runId: string) {
  const [row] = await db.select().from(processingRuns).where(eq(processingRuns.id, runId));
  return row!;
}

export async function session(sessionId: string) {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  return row!;
}

export async function runsOf(sessionId: string) {
  return db.select().from(processingRuns).where(eq(processingRuns.sessionId, sessionId));
}

export async function artifactsOf(sessionId: string) {
  return db.select().from(sessionArtifacts).where(eq(sessionArtifacts.sessionId, sessionId));
}

export interface QueuedJob {
  id: string;
  data: Record<string, unknown>;
  startAfter: Date;
}

export async function jobs(
  queue: (typeof JOB_QUEUES)[keyof typeof JOB_QUEUES],
): Promise<QueuedJob[]> {
  const rows = await db.execute<{ id: string; data: Record<string, unknown>; start_after: Date }>(
    sql`select id, data, start_after from pgboss.job where name = ${queue} order by created_on, id`,
  );
  return rows.map((row) => ({
    id: row.id,
    data: row.data,
    startAfter: new Date(row.start_after),
  }));
}

export function artifactWrite(name: string): SessionArtifactWrite {
  return {
    bucket: "libby-artifacts",
    objectKey: `artifacts/${name}.json`,
    contentType: "application/json",
    formatVersion: 1,
    byteSize: 128,
    sha256: "0".repeat(64),
  };
}

// A wait reports whether it began by comparing its start to the millisecond,
// so a test steps a fake clock between waits. Only Date is faked: the
// database client's timers stay real. db-setup.ts restores the clock.
export function steppedClock(): () => void {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  return () => vi.setSystemTime(Date.now() + 1000);
}

// Gives a run's job in `queue` to a worker, as pg-boss does. A run without one
// gets one, for tests that begin later.
export async function takeRunJob(
  queue: (typeof JOB_QUEUES)[keyof typeof JOB_QUEUES],
  runId: string,
): Promise<{ id: string; retryCount: number }> {
  await startJobQueue();
  const take = () =>
    db.execute<{ id: string; retryCount: number }>(sql`
      update pgboss.job set state = 'active', started_on = now(), heartbeat_on = now()
      where id = (select id from pgboss.job where name = ${queue} and data->>'runId' = ${runId}
        and state in ('created', 'retry') order by created_on limit 1)
      returning id, retry_count as "retryCount"`);
  const [taken] = await take();
  if (taken) return taken;
  await (await startJobQueue()).send(queue, { runId });
  return (await take())[0]!;
}
