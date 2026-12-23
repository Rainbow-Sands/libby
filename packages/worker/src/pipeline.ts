import { unlink } from "node:fs/promises";
import path from "node:path";
import {
  beginClosingSession,
  createRecordingSession,
  finishClosingSession,
  getAudioSegmentRefs,
  getRecordingStoppedAt,
  LOST_CLIP_MESSAGE,
  listOrphanedAudioObject,
  markSegmentAudioFailed,
  markSegmentDiscarded,
  markSegmentReady,
  registerLateSegments,
  type LateRegistration,
  registerRecordingSegment,
  retryWorldUpdate,
  startFailedTranscriptionRetry,
  startInferenceRegeneration,
  startTranscriptRegeneration,
  type CreateRecordingSessionInput,
  type RetryWorldUpdateResult,
  type SegmentReadyResult,
} from "@rainbot/db";
import { audioObjectKey, getAudioStorage } from "@rainbot/storage";
import { provesDamaged, truncateClip } from "./clip-audio.ts";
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
}

async function withRetry<T>(
  operation: () => Promise<T>,
  retryDelaysMs: readonly number[],
): Promise<T> {
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const delay = retryDelaysMs[attempt];
      if (delay === undefined || Date.now() - startedAt + delay > CLIP_RETRY_WINDOW_MS) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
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
// or "unreadable" when ffmpeg says the file is damaged, so it can never be cut.
async function cutAtStop(
  sessionId: string,
  localPath: string,
  ref: SegmentRef,
): Promise<{ endedAt?: string } | "nothing" | "unreadable"> {
  const stoppedAt = await getRecordingStoppedAt(sessionId);
  if (!stoppedAt || (ref.endedAt && new Date(ref.endedAt) < stoppedAt)) {
    return { endedAt: ref.endedAt };
  }
  const seconds = (stoppedAt.getTime() - Date.parse(ref.timestamp)) / 1000;
  try {
    if (!(await truncateClip(localPath, seconds))) return "nothing";
  } catch (error) {
    if (!provesDamaged(error, localPath)) throw error;
    console.error(
      `[pipeline] segment ${ref.segmentId} can't be cut where its session was stopped; deleting it:`,
      error,
    );
    return "unreadable";
  }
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
  { retryDelaysMs = CLIP_RETRY_DELAYS_MS, alreadyFailed = false }: ClipRetryOptions = {},
): Promise<SegmentReadyResult> {
  const objectKey = audioObjectKey(sessionId, ref.segmentId, ref.audioFile);
  const contentType = audioMimeType(ref.audioFile);

  let endedAt: string | undefined;
  let result: SegmentReadyResult;
  try {
    // Asked once the clip is finished, so a later stop can't concern it. When
    // it can't be asked or the clip can't be cut, nothing is uploaded.
    const cut = await withRetry(() => cutAtStop(sessionId, localPath, ref), retryDelaysMs);
    if (typeof cut === "string") {
      if (cut === "nothing") {
        await markSegmentDiscarded(sessionId, runId, ref.segmentId, AFTER_STOP_MESSAGE);
      } else {
        await markSegmentAudioFailed(sessionId, runId, ref.segmentId, LOST_CLIP_MESSAGE);
      }
      await unlink(localPath).catch(() => undefined);
      return "refused";
    }
    endedAt = cut.endedAt;
    await withRetry(
      () => getAudioStorage().uploadFile(objectKey, localPath, contentType),
      retryDelaysMs,
    );
    result = await withRetry(
      () => markSegmentReady(sessionId, runId, ref.segmentId, endedAt),
      retryDelaysMs,
    );
  } catch (error) {
    // The local file is kept: it is the only copy until an upload succeeds.
    if (alreadyFailed) throw error;
    const message = error instanceof Error ? error.stack || error.message : String(error);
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
  await unlink(localPath).catch(() => undefined);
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

export async function beginSessionShutdown(sessionId: string, runId: string): Promise<void> {
  await beginClosingSession(sessionId, runId);
}

export async function finishSessionShutdown(sessionId: string, runId: string): Promise<void> {
  await finishClosingSession(sessionId, runId);
}

export async function requestInferenceRegeneration(sessionId: string): Promise<string> {
  return startInferenceRegeneration(sessionId);
}

export async function requestTranscriptRegeneration(sessionId: string): Promise<string> {
  const refs = await getAudioSegmentRefs(sessionId);
  return startTranscriptRegeneration(sessionId, refs);
}

export async function requestFailedTranscriptionRetry(sessionId: string): Promise<string> {
  return startFailedTranscriptionRetry(sessionId);
}

// Puts a session's failed world update back in its campaign's world chain;
// retryWorldUpdate wakes the chain in the same transaction.
export async function requestWorldUpdateRetry(sessionId: string): Promise<RetryWorldUpdateResult> {
  return retryWorldUpdate(sessionId);
}
