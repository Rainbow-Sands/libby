import { unlink } from "node:fs/promises";
import path from "node:path";
import {
  beginClosingSession,
  createRecordingSession,
  finishClosingSession,
  getAudioSegmentRefs,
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

export interface ClipRetryOptions {
  retryDelaysMs?: readonly number[];
}

async function withRetry<T>(
  operation: () => Promise<T>,
  retryDelaysMs: readonly number[],
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const delay = retryDelaysMs[attempt];
      if (delay === undefined) throw error;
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

export async function completeAudioSegment(
  sessionId: string,
  runId: string,
  localPath: string,
  ref: SegmentRef,
  { retryDelaysMs = CLIP_RETRY_DELAYS_MS }: ClipRetryOptions = {},
): Promise<void> {
  const objectKey = audioObjectKey(sessionId, ref.segmentId, ref.audioFile);
  const contentType = audioMimeType(ref.audioFile);

  try {
    await withRetry(
      () => getAudioStorage().uploadFile(objectKey, localPath, contentType),
      retryDelaysMs,
    );
    await withRetry(
      () => markSegmentReady(sessionId, runId, ref.segmentId, ref.endedAt),
      retryDelaysMs,
    );
  } catch (error) {
    // The local file is kept: it is the only copy until an upload succeeds.
    const message = error instanceof Error ? error.stack || error.message : String(error);
    await markSegmentAudioFailed(sessionId, runId, ref.segmentId, message, ref.endedAt).catch(
      (markError: unknown) => {
        console.error(`[pipeline] could not mark segment ${ref.segmentId} failed:`, markError);
      },
    );
    throw error;
  }
  await unlink(localPath).catch(() => undefined);
}

// For a clip that went straight to the audio bucket as it arrived, such as a
// per-player upload streamed from the web request: only the row moves on.
export async function completeUploadedAudioSegment(
  sessionId: string,
  runId: string,
  ref: SegmentRef,
  { retryDelaysMs = CLIP_RETRY_DELAYS_MS }: ClipRetryOptions = {},
): Promise<void> {
  try {
    await withRetry(
      () => markSegmentReady(sessionId, runId, ref.segmentId, ref.endedAt),
      retryDelaysMs,
    );
  } catch (error) {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    await markSegmentAudioFailed(sessionId, runId, ref.segmentId, message, ref.endedAt).catch(
      (markError: unknown) => {
        console.error(`[pipeline] could not mark segment ${ref.segmentId} failed:`, markError);
      },
    );
    throw error;
  }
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
