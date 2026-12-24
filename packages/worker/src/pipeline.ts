import { access, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import {
  beginClosingSession,
  createRecordingSession,
  finishClosingSession,
  getAudioSegmentRefs,
  getMissedAudio,
  getRecordingStoppedAt,
  EMPTY_CLIP_MESSAGE,
  countFailedTranscriptions,
  describeDatabaseError,
  hasUnpublishedText,
  listOrphanedAudioObject,
  listUnsplitTracks,
  markSegmentAudioFailed,
  markSegmentDiscarded,
  markSegmentReady,
  registerLateSegments,
  type LateRegistration,
  registerRecordingSegment,
  removeRecordedSegments,
  retryWorldUpdate,
  startFailedTranscriptionRetry,
  startInferenceRegeneration,
  startSpeakerDetectionAgain,
  startTranscriptRebuild,
  startTranscriptRegeneration,
  type CreateRecordingSessionInput,
  type MissedAudio,
  type RetryWorldUpdateResult,
  type SessionArtifactRef,
  type SegmentReadyResult,
} from "@rainbot/db";
import {
  ArtifactIntegrityError,
  audioObjectKey,
  audioObjectPrefix,
  getArtifactStorage,
  getAudioStorage,
  loadTranscriptArtifact,
} from "@rainbot/storage";
import { truncateClip } from "./clip-cut.ts";
import type { SegmentRef } from "./types.ts";

export function audioMimeType(filename: string): string {
  switch (path.extname(filename).toLowerCase()) {
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".m4a":
    case ".mp4":
      return "audio/mp4";
    case ".webm":
      return "audio/webm";
    case ".flac":
      return "audio/flac";
    default:
      return "audio/ogg";
  }
}

// A storage or database blip during a clip upload should not cost the clip.
// Retries back off for about a minute in all before the clip is marked failed;
// its local file is kept so shutdown or recovery can try again.
export const CLIP_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

// No retry starts later than this after the first attempt. Storage that hangs
// takes minutes to fail one attempt (STORAGE_TIMEOUTS, three tries by the
// SDK), which every retry would add again.
export const CLIP_RETRY_WINDOW_MS = 120_000;

export interface ClipRetryOptions {
  retryDelaysMs?: readonly number[];
  // The clip is on record as failed already: failing again writes nothing.
  alreadyFailed?: boolean;
  // Runs everything that is done with the clip's file or beside it. The bot passes its own
  // (disk.ts there), so that a disk that hangs can't stop it.
  onDisk?: OnDisk;
}

export type OnDisk = <T>(file: string, work: () => Promise<T>) => Promise<T>;

const WAIT_CHECK_MS = 1_000;

// Waits, but no longer than about a second once `worthwhile` says no.
async function waitWhile(worthwhile: () => Promise<boolean>, ms: number): Promise<void> {
  for (let left = ms; left > 0 && (await worthwhile()); left -= WAIT_CHECK_MS) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, WAIT_CHECK_MS)));
  }
}

async function withRetry<T>(
  operation: () => Promise<T>,
  retryDelaysMs: readonly number[],
  // Checked before each new attempt.
  worthwhile: () => Promise<boolean> = async () => true,
): Promise<T> {
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const delay = retryDelaysMs[attempt];
      if (delay === undefined || Date.now() - startedAt + delay > CLIP_RETRY_WINDOW_MS) throw error;
      await waitWhile(worthwhile, delay);
      if (!(await worthwhile())) throw error;
    }
  }
}

export async function startRecordingSession(input: CreateRecordingSessionInput): Promise<string> {
  return createRecordingSession(input);
}

function audioSegmentRef(sessionId: string, ref: SegmentRef) {
  return {
    segmentId: ref.segmentId,
    audioObjectKey: audioObjectKey(sessionId, ref.segmentId, ref.audioFile),
    timestamp: ref.timestamp,
    userId: ref.userId,
    username: ref.username,
  };
}

export async function registerAudioSegment(
  sessionId: string,
  runId: string,
  ref: SegmentRef,
): Promise<void> {
  await registerRecordingSegment(sessionId, runId, audioSegmentRef(sessionId, ref));
}

// Registers clips that were recorded while the database couldn't be reached
// (see registerLateSegments).
export async function registerLateAudioSegments(
  sessionId: string,
  runId: string,
  refs: readonly SegmentRef[],
): Promise<LateRegistration> {
  return registerLateSegments(
    sessionId,
    runId,
    refs.map((ref) => ({ ...audioSegmentRef(sessionId, ref), endedAt: ref.endedAt })),
  );
}

const AFTER_STOP_MESSAGE = "Nothing in this clip was said before its session was stopped";

// Drops what a finished clip recorded after an admin stopped its session:
// Libby must never keep that. A clip whose end isn't known (the bot crashed)
// is cut too, which leaves a shorter one as it is. So is one that ended right
// at the stop: that is what an uncut clip's row says (registerLateSegments).
// Returns the clip's end, or "nothing" when none of it came before the stop,
// or "unreadable" when not one page of audio from before it can be read.
async function cutAtStop(
  sessionId: string,
  localPath: string,
  ref: SegmentRef,
  onDisk: OnDisk,
): Promise<{ endedAt?: string } | "nothing" | "unreadable"> {
  const stoppedAt = await getRecordingStoppedAt(sessionId);
  if (!stoppedAt || (ref.endedAt && new Date(ref.endedAt) < stoppedAt)) {
    return { endedAt: ref.endedAt };
  }
  const seconds = (stoppedAt.getTime() - Date.parse(ref.timestamp)) / 1000;
  // Beside the session's clips/, where the recorder puts a clip it can't use.
  const leftOutDir = path.join(path.dirname(localPath), "..", "unusable");
  const left = await onDisk(localPath, () => truncateClip(localPath, seconds, leftOutDir));
  if (left === "unreadable") {
    console.error(
      `[pipeline] nothing before its session was stopped can be read in segment ${ref.segmentId}; deleting it`,
    );
  }
  if (left !== "cut") return left;
  return { endedAt: ref.endedAt && stoppedAt.toISOString() };
}

// Uploads a finished clip and saves it (markSegmentReady), without anything
// said after the session was stopped (cutAtStop). A clip refused
// for good (discarded, or gone with its session) leaves no copies: its
// upload is deleted (listed in orphaned_objects if storage refuses, for the
// worker's sweep) along with the local file. Saved clips' local files are deleted too; a clip whose
// upload or save failed keeps its file, the only copy of its audio.
export async function completeAudioSegment(
  sessionId: string,
  runId: string,
  localPath: string,
  ref: SegmentRef,
  {
    retryDelaysMs = CLIP_RETRY_DELAYS_MS,
    alreadyFailed = false,
    onDisk = (_file, work) => work(),
  }: ClipRetryOptions = {},
): Promise<SegmentReadyResult> {
  const objectKey = audioObjectKey(sessionId, ref.segmentId, ref.audioFile);
  const contentType = audioMimeType(ref.audioFile);
  const deleteFile = () => onDisk(localPath, () => unlink(localPath)).catch(() => undefined);

  let endedAt: string | undefined;
  let result: SegmentReadyResult;
  try {
    // Asked once the clip is finished, so a later stop can't concern it. When
    // it can't be asked or the clip can't be cut, nothing is uploaded.
    // Someone who deletes the file wants the clip gone, so there is nothing to
    // try again. A disk that fails to say may have it.
    const hasFile = () =>
      onDisk(localPath, () => access(localPath)).then(
        () => true,
        (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
      );
    const cut = await withRetry(
      () => cutAtStop(sessionId, localPath, ref, onDisk),
      retryDelaysMs,
      hasFile,
    );
    if (typeof cut === "string") {
      if (cut === "nothing") {
        await markSegmentDiscarded(sessionId, runId, ref.segmentId, AFTER_STOP_MESSAGE);
      } else {
        await markSegmentAudioFailed(sessionId, runId, ref.segmentId, EMPTY_CLIP_MESSAGE);
      }
      await deleteFile();
      return "refused";
    }
    endedAt = cut.endedAt;
    await withRetry(
      async () => {
        // At most a few megabytes. A stream would read from the disk for as long as storage
        // takes.
        const audio = await onDisk(localPath, () => readFile(localPath));
        await getAudioStorage().uploadBytes(objectKey, audio, contentType);
      },
      retryDelaysMs,
      hasFile,
    );
    result = await withRetry(
      () => markSegmentReady(sessionId, runId, ref.segmentId, endedAt),
      retryDelaysMs,
    );
  } catch (error) {
    // The local file is kept: it is the only copy until an upload succeeds.
    if (alreadyFailed) throw error;
    const message =
      describeDatabaseError(error) ??
      (error instanceof Error ? error.stack || error.message : String(error));
    await markSegmentAudioFailed(sessionId, runId, ref.segmentId, message, endedAt).catch(
      (markError: unknown) => {
        console.error(`[pipeline] could not mark segment ${ref.segmentId} failed:`, markError);
      },
    );
    throw error;
  }
  if (result === "refused") {
    console.warn(`[pipeline] segment ${ref.segmentId} was refused; deleting its upload`);
    const left = await getAudioStorage()
      .deleteObjects([objectKey])
      .catch((error: unknown) => {
        console.error(`[pipeline] could not delete refused segment ${ref.segmentId}:`, error);
        return [objectKey];
      });
    // markSegmentReady listed it already when the clip has a row; one whose
    // row is gone is listed here, so the orphan sweep still removes it.
    if (left.length) {
      await listOrphanedAudioObject(objectKey).catch((error: unknown) => {
        console.error(`[pipeline] could not list refused upload ${objectKey}:`, error);
      });
    }
  }
  await deleteFile();
  return result;
}

export async function discardAudioSegment(
  sessionId: string,
  runId: string,
  segmentId: string,
  reason?: string,
): Promise<void> {
  await markSegmentDiscarded(sessionId, runId, segmentId, reason);
}

// Takes clips out of a session whatever has become of them, for audio that
// should not have been recorded. An upload still running is refused when it ends
// (completeAudioSegment), and one storage won't delete now is left to the
// worker's sweep.
export async function removeAudioSegments(
  sessionId: string,
  segmentIds: readonly string[],
  reason: string,
): Promise<void> {
  const segments = segmentIds.map((segmentId) => ({
    segmentId,
    audioObjectKey: audioObjectKey(sessionId, segmentId, `clips/${segmentId}.ogg`),
  }));
  const objectKeys = await removeRecordedSegments(sessionId, segments, reason);
  if (!objectKeys.length) return;
  await getAudioStorage()
    .deleteObjects(objectKeys)
    .catch((error: unknown) => {
      console.error(`[pipeline] could not delete removed clips of ${sessionId} yet:`, error);
    });
}

export async function beginSessionShutdown(sessionId: string, runId: string): Promise<void> {
  await beginClosingSession(sessionId, runId);
}

export async function finishSessionShutdown(
  sessionId: string,
  runId: string,
  endedAt?: Date,
): Promise<void> {
  await finishClosingSession(sessionId, runId, endedAt);
}

export async function requestInferenceRegeneration(sessionId: string): Promise<string> {
  return startInferenceRegeneration(sessionId);
}

// How long the storage may take to answer, while an admin waits.
const AUDIO_CHECK_MS = 10_000;

// Asked each time, never remembered: deleted files may be restored, and a wrong
// bucket corrected. Storage that can't say is no reason to refuse anything.
async function missingAudio(sessionId: string, objectKeys: string[]): Promise<string[]> {
  try {
    const prefix = audioObjectPrefix(sessionId);
    return await getAudioStorage().findMissing(prefix, objectKeys, AUDIO_CHECK_MS);
  } catch (error) {
    console.warn(`Could not check whether session ${sessionId} still has its audio:`, error);
    return [];
  }
}

// Whether running a session again would find nothing: storage had none of the
// audio it needs, and still has none ("session": all there was of it, "clips":
// all that a finished one misses). Null when a run may help.
export async function findMissedAudio(sessionId: string): Promise<MissedAudio["what"] | null> {
  const missed = await getMissedAudio(sessionId);
  if (!missed) return null;
  const { what, audioObjectKeys } = missed;
  const missing = await missingAudio(sessionId, audioObjectKeys);
  return missing.length === audioObjectKeys.length ? what : null;
}

// Whether a transcript's stored file is known to be damaged or gone. It may be
// in another bucket than new ones are saved in, so that is the one asked about.
async function isTranscriptLost(transcript: SessionArtifactRef): Promise<boolean> {
  const storage = getArtifactStorage();
  const signal = AbortSignal.timeout(AUDIO_CHECK_MS);
  try {
    await loadTranscriptArtifact(transcript, {
      downloadText: (objectKey, bucket) => storage.downloadText(objectKey, bucket, signal),
    });
    return false;
  } catch (error) {
    if (error instanceof ArtifactIntegrityError) return true;
    return storage.isMissing(error, transcript.bucket, signal);
  }
}

// Whether to cut a session's uncut tracks. The clips alone would leave out a
// player whose track was never cut. One that storage didn't have counts once it
// is back; until then a finished session is transcribed again without it, as it
// is without one that breaks ffmpeg.
async function hasTracksToCut(sessionId: string, finished: boolean): Promise<boolean> {
  const tracks = await listUnsplitTracks(sessionId);
  if (tracks.length === 0) return false;
  if (!finished || tracks.some(({ gone, breaks }) => !gone && !breaks)) return true;
  const keys = tracks.filter(({ gone }) => gone).map((track) => track.audioObjectKey);
  return (await missingAudio(sessionId, keys)).length < keys.length;
}

// `transcript` is the one people read now. While some of the audio is missing,
// it isn't replaced by one that is part old and part new: "audio-missing", and
// nothing starts. If its own file is lost, it is put together again from the
// text the clips have, unless some of that is lost too: "transcript-lost". Text that
// an earlier run got and never published is worth a new one: then only the clips
// without text are transcribed again.
export async function requestTranscriptRegeneration(
  sessionId: string,
  transcript: SessionArtifactRef | null = null,
): Promise<"started" | "audio-missing" | "transcript-lost"> {
  if (await hasTracksToCut(sessionId, transcript !== null)) {
    await startFailedTranscriptionRetry(sessionId);
    return "started";
  }
  const refs = await getAudioSegmentRefs(sessionId);
  // A recording of the whole table has no clips until its voices are found.
  if (refs.length === 0 && (await startSpeakerDetectionAgain(sessionId))) return "started";
  if (transcript && refs.length > 0) {
    const keys = refs.map((ref) => ref.audioObjectKey);
    const missing = await missingAudio(sessionId, keys);
    if (missing.length > 0) {
      const lost = await isTranscriptLost(transcript);
      if (!lost) {
        if (!(await hasUnpublishedText(sessionId))) return "audio-missing";
        if ((await countFailedTranscriptions(sessionId)) > 0) {
          await startFailedTranscriptionRetry(sessionId);
          return "started";
        }
      }
      const rebuild = await startTranscriptRebuild(sessionId, missing);
      if (rebuild.kind === "started") return "started";
      if (!lost) return "audio-missing";
      if (rebuild.kind === "text-lost") return "transcript-lost";
    }
  }
  await startTranscriptRegeneration(sessionId, refs);
  return "started";
}

export async function requestFailedTranscriptionRetry(sessionId: string): Promise<string> {
  return startFailedTranscriptionRetry(sessionId);
}

// Puts a session's failed world update back in its campaign's world chain;
// retryWorldUpdate wakes the chain in the same transaction.
export async function requestWorldUpdateRetry(sessionId: string): Promise<RetryWorldUpdateResult> {
  return retryWorldUpdate(sessionId);
}
