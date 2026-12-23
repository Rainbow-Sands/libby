import { unlink } from "node:fs/promises";
import path from "node:path";
import {
  beginClosingSession,
  createRecordingSession,
  finishClosingSession,
  getAudioSegmentRefs,
  listOrphanedAudioObject,
  markSegmentAudioFailed,
  markSegmentDiscarded,
  markSegmentReady,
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

export async function registerAudioSegment(
  sessionId: string,
  runId: string,
  ref: SegmentRef,
): Promise<void> {
  await registerRecordingSegment(sessionId, runId, {
    segmentId: ref.segmentId,
    audioObjectKey: audioObjectKey(sessionId, ref.segmentId, ref.audioFile),
    timestamp: ref.timestamp,
    userId: ref.userId,
    username: ref.username,
  });
}

// Uploads a finished clip and saves it (markSegmentReady). A clip refused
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

  let result: SegmentReadyResult;
  try {
    await withRetry(
      () => getAudioStorage().uploadFile(objectKey, localPath, contentType),
      retryDelaysMs,
    );
    result = await withRetry(
      () => markSegmentReady(sessionId, runId, ref.segmentId, ref.endedAt),
      retryDelaysMs,
    );
  } catch (error) {
    // The local file is kept: it is the only copy until an upload succeeds.
    if (alreadyFailed) throw error;
    const message = error instanceof Error ? error.stack || error.message : String(error);
    await markSegmentAudioFailed(sessionId, runId, ref.segmentId, message, ref.endedAt).catch(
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
