import { randomUUID } from "node:crypto";
import { and, asc, eq, getTableColumns, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { audioKeptFromSql, audioLimit, hasExpired } from "./audio-limit.ts";
import { db, type DatabaseTransaction } from "./client.ts";
import type { HoldReason, SessionSource } from "./domain.ts";
import { JOB_QUEUES, endJobAttempt, enqueueJob, enqueueJobs, startJobQueue } from "./jobs.ts";
import { listOrphanedAudioObjects } from "./orphaned-objects.ts";
import { waitingSpeakerDetectionJobId } from "./processing-state.ts";
import {
  campaignMembers,
  orphanedObjects,
  processingRuns,
  sessionArtifacts,
  sessionSegments,
  sessionSpeakers,
  sessions,
} from "./schema.ts";
import {
  namesChangedSql,
  namesInUseSql,
  rememberNamingSql,
  voiceInWorldSql,
} from "./speaker-naming.ts";
import { meanEmbedding } from "./speaker-turns.ts";
import { failRun } from "./run-failure.ts";
import { laterRunNotification } from "./run-notification.ts";
import { markProcessingRunWaiting } from "./run-waiting.ts";
import { laterRunSession } from "./run-session-status.ts";
import {
  advanceTranscriptionBarrier,
  lockRun,
  sessionAudioExpired,
  takeOverClips,
} from "./transcription.ts";
import { lockWorld, putAwayNotesWithoutLines, rejoinWorld } from "./world-requeue.ts";

export interface CreateRoomRecordingInput {
  id: string;
  campaignId: string;
  startedAt: Date;
  // When the recording was stored, if that isn't now: the days it is kept count
  // from there (audioKeptFromSql).
  storedAt?: Date;
  recordingObjectKey: string;
  expectedSpeakers: number | null;
}

// A room recording starts in "detecting": the session, its run and the
// speaker-detection job are written together, after the upload is saved.
export async function createRoomRecordingSession(input: CreateRoomRecordingInput): Promise<string> {
  await startJobQueue();
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(sessions).values({
      id: input.id,
      campaignId: input.campaignId,
      channelId: "upload",
      sessionDir: "",
      activeRunId: runId,
      status: "detecting",
      source: "room",
      recordingObjectKey: input.recordingObjectKey,
      expectedSpeakers: input.expectedSpeakers,
      startedAt: input.startedAt,
    });
    await tx.insert(processingRuns).values({
      id: runId,
      sessionId: input.id,
      kind: "recording",
      status: "detecting",
      createdAt: input.storedAt,
    });
    await enqueueJob(tx, JOB_QUEUES.detectSpeakers, { sessionId: input.id, runId }, runId);
  });
  return runId;
}

// What a run stores when speaker detection ended for good, because of the
// recording itself. The session page explains both, and refuses another run.
export const ROOM_RECORDING_UNREADABLE =
  "Libby couldn't read the recording uploaded for this session.";
export const ROOM_RECORDING_GONE = "Libby no longer has the recording uploaded for this session.";

// What it stores when storage doesn't have the recording: that, or that it was
// older than AUDIO_KEEP_DAYS.
export async function describeMissingRecording(sessionId: string, bucket: string): Promise<string> {
  const { days } = audioLimit();
  if (days === null) return ROOM_RECORDING_GONE;
  const [session] = await db
    .select({ from: audioKeptFromSql() })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return session?.from && hasExpired(session.from, days)
    ? sessionAudioExpired(bucket, days)
    : ROOM_RECORDING_GONE;
}

// Looks for the voices again in a room recording whose detection failed, in a
// new run with its own tries and the usual billing check before each. Null when
// that isn't what the session needs: it has clips to transcribe instead, or no
// whole recording. Locks the session first (see "Session and run lock order"),
// so of two requests one starts, and none starts in a deleted session.
export async function startSpeakerDetectionAgain(sessionId: string): Promise<string | null> {
  await startJobQueue();
  const runId = randomUUID();
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select({
        activeRunId: sessions.activeRunId,
        status: sessions.status,
        source: sessions.source,
        recordingObjectKey: sessions.recordingObjectKey,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .for("update");
    if (!session) throw new Error(`Session ${sessionId} was not found`);
    if (session.activeRunId) throw new Error(`Session ${sessionId} is already being processed`);
    if (session.source !== "room" || session.status !== "failed" || !session.recordingObjectKey) {
      return null;
    }
    const [clip] = await tx
      .select({ id: sessionSegments.segmentId })
      .from(sessionSegments)
      .where(eq(sessionSegments.sessionId, sessionId))
      .limit(1);
    if (clip) return null;

    await tx.insert(processingRuns).values({
      id: runId,
      sessionId,
      kind: "retranscription",
      status: "detecting",
      ...(await laterRunNotification(tx, sessionId)),
    });
    await enqueueJob(tx, JOB_QUEUES.detectSpeakers, { sessionId, runId }, runId);
    await tx
      .update(sessions)
      .set({ activeRunId: runId, ...laterRunSession("detecting"), speakersConfirmedAt: null })
      .where(eq(sessions.id, sessionId));
    return runId;
  });
}

export interface SpeakerDetectionTarget {
  sessionId: string;
  runId: string;
  campaignId: string;
  startedAt: Date;
  recordingObjectKey: string;
  expectedSpeakers: number | null;
  // What the run is waiting for, and since when, while it waits for the AI
  // settings or a provider outage.
  waitingFor: HoldReason | null;
  waitingSince: Date | null;
}

// The recording to detect speakers in, while the run is still waiting for it.
export async function getSpeakerDetectionTarget(
  sessionId: string,
  runId: string,
): Promise<SpeakerDetectionTarget | null> {
  const [row] = await db
    .select({
      campaignId: sessions.campaignId,
      startedAt: sessions.startedAt,
      recordingObjectKey: sessions.recordingObjectKey,
      expectedSpeakers: sessions.expectedSpeakers,
      waitingFor: processingRuns.waitingFor,
      waitingSince: processingRuns.waitingSince,
    })
    .from(sessions)
    .innerJoin(processingRuns, eq(processingRuns.id, sessions.activeRunId))
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.activeRunId, runId),
        eq(processingRuns.status, "detecting"),
      ),
    )
    .limit(1);
  if (!row?.recordingObjectKey) return null;
  return { sessionId, runId, ...row, recordingObjectKey: row.recordingObjectKey };
}

export interface DetectedSpeaker {
  label: string;
  position: number;
  talkSeconds: number;
  turns: [number, number][];
  samples: string[];
  embedding: number[] | null;
}

export interface DetectedClip {
  segmentId: string;
  audioObjectKey: string;
  timestamp: string;
  // When the clip's audio ends, so a clip that is never transcribed is a gap
  // of the right length.
  endedAt: string;
  label: string;
  username: string;
}

// Records what speaker detection found and starts transcribing every clip, in
// one transaction, so a retried detection job either finds the run already
// moved on or starts from nothing.
export async function completeSpeakerDetection(
  sessionId: string,
  runId: string,
  speakers: DetectedSpeaker[],
  clips: DetectedClip[],
): Promise<boolean> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: processingRuns.status })
      .from(processingRuns)
      .where(and(eq(processingRuns.id, runId), eq(processingRuns.sessionId, sessionId)))
      .for("update");
    if (run?.status !== "detecting") {
      if (run) await removeUnstoredClips(tx, sessionId, speakers, clips);
      return false;
    }

    await tx.delete(sessionSpeakers).where(eq(sessionSpeakers.sessionId, sessionId));
    if (speakers.length > 0) {
      await tx.insert(sessionSpeakers).values(
        speakers.map((speaker) => ({
          sessionId,
          label: speaker.label,
          position: speaker.position,
          talkSeconds: speaker.talkSeconds,
          turns: speaker.turns,
          samples: speaker.samples,
          embedding: speaker.embedding,
        })),
      );
    }

    await keepStoredClips(tx, sessionId, speakers, clips);

    const segments = clips.map((clip) => ({
      sessionId,
      segmentId: clip.segmentId,
      audioObjectKey: clip.audioObjectKey,
      recordedAt: clip.timestamp,
      endedAt: clip.endedAt,
      userId: clip.label,
      username: clip.username,
      audioStatus: "ready" as const,
      transcriptionRunId: runId,
      transcriptionStatus: "pending" as const,
      transcriptionJobId: randomUUID(),
    }));
    for (let start = 0; start < segments.length; start += 500) {
      await tx
        .insert(sessionSegments)
        .values(segments.slice(start, start + 500))
        .onConflictDoNothing();
    }
    await enqueueJobs(
      tx,
      JOB_QUEUES.transcribeSegment,
      segments.map(({ segmentId, transcriptionJobId: jobId }) => ({
        id: jobId,
        data: { jobId, sessionId, runId, segmentId },
      })),
    );

    await tx
      .update(processingRuns)
      // Detection got past anything it was waiting for.
      .set({
        status: "transcribing",
        keptAnswer: null,
        waitingFor: null,
        waitingSince: null,
        waitingReasonSince: null,
        billingWaitingSince: null,
        error: null,
        updatedAt: new Date(),
      })
      .where(eq(processingRuns.id, runId));
    await tx
      .update(sessions)
      .set({
        status: "transcribing",
        endedAt: new Date(),
        // A recording with no voices in it has nobody to name.
        ...(speakers.length === 0 ? { speakersConfirmedAt: new Date() } : {}),
      })
      .where(eq(sessions.id, sessionId));
    await advanceTranscriptionBarrier(tx, runId);
    return true;
  });
}

// Lists the files of a detection that found another one stored, for the sweep to
// remove (orphaned_objects): deleting the session goes by the clips it has. Those
// that are stored stay, since a detection told twice that it is done gets here too.
// A session without clips may be detected again (its run failed, whatever the one
// stored found), into files with the same names: nothing is listed then, and the
// files stay behind.
async function removeUnstoredClips(
  tx: DatabaseTransaction,
  sessionId: string,
  speakers: DetectedSpeaker[],
  clips: DetectedClip[],
): Promise<void> {
  const rows = await tx
    .select({ segmentId: sessionSegments.segmentId })
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, sessionId));
  if (rows.length === 0) return;
  const stored = new Set(rows.map((row) => row.segmentId));
  const unstored = clips.filter((clip) => !stored.has(clip.segmentId));
  await listOrphanedAudioObjects(
    unstored.map((clip) => clip.audioObjectKey),
    tx,
  );
  const samples = speakers.flatMap((speaker) => speaker.samples).filter((id) => !stored.has(id));
  if (samples.length === 0) return;
  await tx.execute(sql`
    insert into ${orphanedObjects} (kind, object_key)
    select 'artifact', key from (${sampleKeysSql(sessionId, samples)}) as samples(key)`);
}

// Takes the files of a detection being stored off that list, should one that lost
// have named the same.
async function keepStoredClips(
  tx: DatabaseTransaction,
  sessionId: string,
  speakers: DetectedSpeaker[],
  clips: DetectedClip[],
): Promise<void> {
  const keys = JSON.stringify(clips.map((clip) => clip.audioObjectKey));
  const samples = speakers.flatMap((speaker) => speaker.samples);
  await tx.execute(sql`
    delete from ${orphanedObjects}
    where ${orphanedObjects.bucket} is null and (
      (${orphanedObjects.kind} = 'audio'
        and ${orphanedObjects.objectKey} in (select jsonb_array_elements_text(${keys}::jsonb)))
      or (${orphanedObjects.kind} = 'artifact'
        and ${orphanedObjects.objectKey} in (${sampleKeysSql(sessionId, samples)}))
    )`);
}

// speakerSampleObjectKey of each, as in deleteSession.
const sampleKeysSql = (sessionId: string, samples: readonly string[]) => sql`
  select 'campaigns/' || ${sessions.campaignId} || '/sessions/' || ${sessions.id}
    || '/speakers/' || sample || '.ogg'
  from ${sessions}, jsonb_array_elements_text(${JSON.stringify(samples)}::jsonb) as sample
  where ${sessions.id} = ${sessionId}`;

// Holds speaker detection that needs the AI settings fixed, or a provider
// that is down, and tries it again after delaySeconds without spending the
// job's attempts. Nothing is queued once detection is over. This job ends along with
// it (endJobAttempt), so the recording always has one; a worker that had lost the job
// changes nothing.
export async function waitSpeakerDetection(
  job: { sessionId: string; runId: string; slowHolds?: number },
  attempt: { id: string; retryCount: number },
  reason: HoldReason,
  message: string,
  delaySeconds: number,
): Promise<"began" | "continued" | null> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    await lockRun(tx, job.runId);
    if (!(await endJobAttempt(tx, JOB_QUEUES.detectSpeakers, attempt))) return null;
    const wait = await markProcessingRunWaiting(tx, job.runId, reason, message, "detecting");
    if (wait) {
      await enqueueJob(
        tx,
        JOB_QUEUES.detectSpeakers,
        {
          sessionId: job.sessionId,
          runId: job.runId,
          ...(job.slowHolds ? { slowHolds: job.slowHolds } : {}),
        },
        waitingSpeakerDetectionJobId(attempt.id),
        delaySeconds,
      );
    }
    return wait;
  });
}

export async function failSpeakerDetection(
  sessionId: string,
  runId: string,
  message: string,
): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: processingRuns.status })
      .from(processingRuns)
      .where(and(eq(processingRuns.id, runId), eq(processingRuns.sessionId, sessionId)))
      .for("update");
    if (run?.status === "detecting") await failRun(tx, runId, message);
  });
}

export interface SessionSpeaker {
  label: string;
  position: number;
  talkSeconds: number;
  turns: [number, number][];
  samples: { segmentId: string; text: string | null }[];
  embedding: number[] | null;
  userId: string | null;
  guestName: string | null;
  ignored: boolean;
  // Whether what it said may be in the world's pages (voiceInWorldSql).
  inWorld: boolean;
}

export interface SessionSpeakers {
  sessionId: string;
  status: string;
  confirmedAt: Date | null;
  speakers: SessionSpeaker[];
}

export async function getSessionSpeakers(sessionId: string): Promise<SessionSpeakers | null> {
  const [session] = await db
    .select({
      status: sessions.status,
      source: sessions.source,
      confirmedAt: sessions.speakersConfirmedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (session?.source !== "room") return null;

  const voice = alias(sessionSpeakers, "voice");
  const rows = await db
    .select({ ...getTableColumns(voice), inWorld: voiceInWorldSql() })
    .from(voice)
    .where(eq(voice.sessionId, sessionId))
    .orderBy(asc(voice.position));
  // Nothing a voice left out of the game said is shown. Its samples can still
  // be played, so it can be recognised and brought back.
  const sampleIds = rows.flatMap((row) => (row.ignored ? [] : row.samples));
  const texts =
    sampleIds.length === 0
      ? []
      : await db
          .select({ segmentId: sessionSegments.segmentId, transcript: sessionSegments.transcript })
          .from(sessionSegments)
          .where(
            and(
              eq(sessionSegments.sessionId, sessionId),
              inArray(sessionSegments.segmentId, sampleIds),
            ),
          );
  const textById = new Map(texts.map((row) => [row.segmentId, row.transcript?.text ?? null]));

  return {
    sessionId,
    status: session.status,
    confirmedAt: session.confirmedAt,
    speakers: rows.map((row) => ({
      label: row.label,
      position: row.position,
      talkSeconds: row.talkSeconds,
      turns: row.turns,
      samples: row.samples.map((segmentId) => ({
        segmentId,
        text: textById.get(segmentId) ?? null,
      })),
      embedding: row.embedding,
      userId: row.userId,
      guestName: row.guestName,
      ignored: row.ignored,
      inWorld: row.inWorld,
    })),
  };
}

// Each member's voice, from every confirmed speaker that was them in this
// campaign's other sessions.
export async function getCampaignVoices(
  campaignId: string,
  exceptSessionId: string,
): Promise<Map<string, number[]>> {
  const rows = await db
    .select({ userId: sessionSpeakers.userId, embedding: sessionSpeakers.embedding })
    .from(sessionSpeakers)
    .innerJoin(sessions, eq(sessionSpeakers.sessionId, sessions.id))
    .innerJoin(
      campaignMembers,
      and(
        eq(campaignMembers.campaignId, sessions.campaignId),
        eq(campaignMembers.userId, sessionSpeakers.userId),
      ),
    )
    .where(
      and(
        eq(sessions.campaignId, campaignId),
        ne(sessions.id, exceptSessionId),
        isNotNull(sessions.speakersConfirmedAt),
        isNotNull(sessionSpeakers.embedding),
      ),
    );
  const byUser = new Map<string, number[][]>();
  for (const row of rows) {
    if (!row.userId || !row.embedding) continue;
    byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.embedding]);
  }
  const voices = new Map<string, number[]>();
  for (const [userId, embeddings] of byUser) {
    const voice = meanEmbedding(embeddings);
    if (voice) voices.set(userId, voice);
  }
  return voices;
}

export type SpeakerChoice =
  | { label: string; kind: "member"; userId: string }
  | { label: string; kind: "guest"; name: string }
  | { label: string; kind: "ignore" }
  | { label: string; kind: "unset" };

export type SaveSpeakersResult =
  | { status: "saved" }
  // runId is the run that uses these names: the one in progress, or the
  // rewrite they started. Null when there was nothing to write again.
  | { status: "confirmed"; runId: string | null }
  | { status: "incomplete" }
  | { status: "not-found" };

// Saves who each speaker is. Confirming needs every speaker named. It lets a
// waiting run aggregate, and a session Libby already wrote up is written
// again when a name really changed, unless what it shows has these names
// already. Saving the same names again starts nothing, whatever became of an
// earlier rewrite: only site admins retry one that failed. Once names are
// confirmed, every later save confirms them too.
export async function saveSpeakerAssignments(
  sessionId: string,
  choices: SpeakerChoice[],
  confirm: boolean,
): Promise<SaveSpeakersResult> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    // The session and run lock order (AGENTS.md): the active run first, then
    // the session no stronger than FOR NO KEY UPDATE, since confirming may
    // advance that run's barrier. With no active run confirming may start
    // one, which takes the session FOR UPDATE.
    let session:
      | {
          campaignId: string;
          source: SessionSource;
          activeRunId: string | null;
          confirmedAt: Date | null;
        }
      | undefined;
    // Each attempt is a savepoint: when the active run changed, rolling it
    // back releases that attempt's run and session locks, so the next one
    // takes the new run before the session again.
    const moved = new Error("active run moved");
    for (;;) {
      try {
        session = await tx.transaction(async (sp) => {
          const [seen] = await sp
            .select({ activeRunId: sessions.activeRunId, campaignId: sessions.campaignId })
            .from(sessions)
            .where(eq(sessions.id, sessionId));
          if (seen?.activeRunId) {
            await sp
              .select({ id: processingRuns.id })
              .from(processingRuns)
              .where(eq(processingRuns.id, seen.activeRunId))
              .for("update");
          }
          // The world lock comes between them, as in publishRun: the world
          // must not take the session in from notes that hold a voice being
          // left out (recordWorldUpdate).
          if (seen) await lockWorld(sp, seen.campaignId);
          const [locked] = await sp
            .select({
              campaignId: sessions.campaignId,
              source: sessions.source,
              activeRunId: sessions.activeRunId,
              confirmedAt: sessions.speakersConfirmedAt,
            })
            .from(sessions)
            .where(eq(sessions.id, sessionId))
            .for(seen?.activeRunId ? "no key update" : "update");
          if (seen && locked && locked.activeRunId !== seen.activeRunId) throw moved;
          return locked;
        });
        break;
      } catch (error) {
        if (error !== moved) throw error;
      }
    }
    if (session?.source !== "room") return { status: "not-found" };
    const first = session.confirmedAt === null;
    const confirming = confirm || !first;

    const labels = await tx
      .select({ label: sessionSpeakers.label })
      .from(sessionSpeakers)
      .where(eq(sessionSpeakers.sessionId, sessionId));
    const known = new Set(labels.map((row) => row.label));
    const byLabel = new Map(choices.filter((c) => known.has(c.label)).map((c) => [c.label, c]));
    if (
      confirming &&
      [...known].some((label) => (byLabel.get(label)?.kind ?? "unset") === "unset")
    ) {
      return { status: "incomplete" };
    }

    // One statement for every speaker; it only touches those whose name changed.
    const rows = [...byLabel.values()].map(
      (choice) =>
        sql`(${choice.label}, ${choice.kind === "member" ? choice.userId : null}::varchar, ${
          choice.kind === "guest" ? choice.name : null
        }::text, ${choice.kind === "ignore"}::boolean)`,
    );
    let changed = false;
    if (rows.length > 0) {
      await tx.execute(rememberNamingSql(sessionId));
      const updated = await tx.execute(sql`
        update ${sessionSpeakers}
        set user_id = choice.user_id, guest_name = choice.guest_name,
          ignored = choice.ignored, updated_at = now()
        from (values ${sql.join(rows, sql`, `)}) as choice(label, user_id, guest_name, ignored)
        where ${sessionSpeakers.sessionId} = ${sessionId}
          and ${sessionSpeakers.label} = choice.label
          and (${sessionSpeakers.userId}, ${sessionSpeakers.guestName}, ${sessionSpeakers.ignored})
            is distinct from (choice.user_id, choice.guest_name, choice.ignored)
        returning ${sessionSpeakers.label}`);
      changed = updated.length > 0;
      if (changed) await tx.execute(rememberNamingSql(sessionId));
    }
    if (!confirming) return { status: "saved" };

    if (first || changed) {
      await tx
        .update(sessions)
        .set({ speakersConfirmedAt: new Date() })
        .where(eq(sessions.id, sessionId));
    }
    if (session.activeRunId) {
      const { activeRunId: runId } = session;
      // A run that finished transcribing while it waited for names moves on now.
      await advanceTranscriptionBarrier(tx, runId);
      // One waiting for billing may wait for months, so its transcript gets new
      // names now. A run that is going finds them itself (useNewNames).
      if (await aggregateAgain(tx, runId, isNotNull(processingRuns.billingWaitingSince))) {
        await enqueueJob(tx, JOB_QUEUES.advanceProcessingRun, { runId }, randomUUID());
      }
      return { status: "confirmed", runId };
    }
    // With the choice itself, so it doesn't depend on the rewrite.
    if (changed) await putAwayNotesWithoutLines(tx, sessionId);
    const runId = first || changed ? await reaggregate(tx, sessionId) : null;
    if (changed && !runId) await rejoinWorld(tx, sessionId, session.campaignId);
    return { status: "confirmed", runId };
  });
}

// Sends a run past its transcript back to put that together again when the
// session's names are no longer the ones it has, which takes no AI. A
// regeneration of the recap alone reads the published transcript, so it
// becomes one that makes its own. The run keeps the recap it wrote, if any, in
// case it can't write another (publishWrittenRecap).
async function aggregateAgain(
  tx: DatabaseTransaction,
  runId: string,
  when?: SQL,
): Promise<boolean> {
  const [run] = await tx
    .update(processingRuns)
    .set({
      status: "aggregating",
      kind: sql`case when ${processingRuns.kind} = 'inference' then 'retranscription' else ${processingRuns.kind} end`,
      sourceTranscriptArtifactId: null,
      // It has the old names, or what a voice left out said.
      keptAnswer: null,
      billingWaitingSince: null,
      updatedAt: new Date(),
    })
    .where(and(eq(processingRuns.id, runId), namesChangedSql(), when))
    .returning({ sessionId: processingRuns.sessionId });
  if (!run) return false;
  await takeOverClips(tx, run.sessionId, runId);
  return true;
}

// Before each step that writes from the transcript, and before the run
// publishes: when a name changed since it was made, the run goes back for the
// names as they are now. Its job carries on, so none is queued. The run is locked first, as confirming
// does.
export async function useNewNames(
  runId: string,
  tx: DatabaseTransaction | typeof db = db,
): Promise<boolean> {
  return tx.transaction(async (own) => {
    await own
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
    return aggregateAgain(own, runId);
  });
}

// Puts confirmed names on a session that already went through the pipeline:
// a new run takes over every saved clip and aggregates again, so the
// transcript and recap are rebuilt with the names without re-transcribing.
// It never waits for a clip: one with no transcription keeps its published
// line, or is a gap.
// Null when the session has no transcript to put them in, or shows these
// names already. The caller holds the session FOR UPDATE, with no active run,
// and started the job queue.
async function reaggregate(tx: DatabaseTransaction, sessionId: string): Promise<string | null> {
  const [due] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .innerJoin(
      sessionArtifacts,
      and(
        eq(sessionArtifacts.sessionId, sessions.id),
        eq(sessionArtifacts.kind, "transcript"),
        eq(sessionArtifacts.isCurrent, true),
      ),
    )
    .where(and(eq(sessions.id, sessionId), sql`not ${namesInUseSql()}`));
  if (!due) return null;

  const runId = randomUUID();
  await tx.insert(processingRuns).values({
    id: runId,
    sessionId,
    kind: "retranscription",
    status: "transcribing",
  });
  await takeOverClips(tx, sessionId, runId);
  await tx
    .update(sessions)
    // A finished session stays done, with its old transcript and recap,
    // until the run publishes; one that never finished moves on.
    .set({ activeRunId: runId, ...laterRunSession("transcribing") })
    .where(eq(sessions.id, sessionId));
  await advanceTranscriptionBarrier(tx, runId, { hasPublishedLines: true });
  return runId;
}

// The clips of voices left out in Who's who, by session, whether the names are
// confirmed or only saved. A published transcript keeps its lines until it is
// rewritten; readers hide the ones of these clips (withoutClips). A clip keeps
// the voice it was cut for whatever names are applied, so this never guesses.
export async function getLeftOutClips(sessionIds: string[]): Promise<Map<string, Set<string>>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await db
    .select({
      sessionId: sessionSpeakers.sessionId,
      clips: sql<string[]>`array_agg(${sessionSegments.segmentId})`,
    })
    .from(sessionSpeakers)
    .innerJoin(
      sessionSegments,
      and(
        eq(sessionSegments.sessionId, sessionSpeakers.sessionId),
        eq(sessionSegments.userId, sessionSpeakers.label),
      ),
    )
    .where(and(inArray(sessionSpeakers.sessionId, sessionIds), eq(sessionSpeakers.ignored, true)))
    .groupBy(sessionSpeakers.sessionId);
  return new Map(rows.map((row) => [row.sessionId, new Set(row.clips)]));
}

// Whether a segment id is one of a session's speaker samples, so only those
// clips can be played back from the artifact bucket.
export async function isSpeakerSample(sessionId: string, segmentId: string): Promise<boolean> {
  const [row] = await db
    .select({ label: sessionSpeakers.label })
    .from(sessionSpeakers)
    .where(
      and(eq(sessionSpeakers.sessionId, sessionId), sql`${sessionSpeakers.samples} ? ${segmentId}`),
    )
    .limit(1);
  return row !== undefined;
}

export interface RoomProgress {
  status: string;
  speakers: number;
  turns: number;
  transcribed: number;
  speakersConfirmed: boolean;
}

// How far a room recording has come, for the steps on its session page. One
// query: the live page polls it.
export async function getRoomProgress(sessionId: string): Promise<RoomProgress | null> {
  const [row] = await db
    .select({
      status: sessions.status,
      source: sessions.source,
      confirmedAt: sessions.speakersConfirmedAt,
      speakers: sql<number>`(select count(*)::int from ${sessionSpeakers} where ${sessionSpeakers.sessionId} = ${sessions.id})`,
      turns: sql<number>`(select count(*)::int from ${sessionSegments} where ${sessionSegments.sessionId} = ${sessions.id})`,
      transcribed: sql<number>`(select count(*)::int from ${sessionSegments} where ${sessionSegments.sessionId} = ${sessions.id} and ${sessionSegments.transcriptionStatus} = 'completed')`,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (row?.source !== "room") return null;
  return {
    status: row.status,
    speakers: row.speakers,
    turns: row.turns,
    transcribed: row.transcribed,
    speakersConfirmed: row.confirmedAt !== null,
  };
}
