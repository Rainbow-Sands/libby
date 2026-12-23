import { statSync } from "node:fs";
import { readdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import {
  getAudioSegmentsForRecovery,
  getSegmentAudioStatuses,
  LOST_CLIP_MESSAGE,
  markSegmentAudioFailed,
} from "@rainbot/db";
import { completeAudioSegment, discardAudioSegment } from "@rainbot/worker";
import { unlessAborted } from "./session-end.ts";

// An Ogg Opus file with only its mandatory header pages (OpusHead/OpusTags)
// and no real audio is well under this. A stream error that fires almost
// immediately after an activation starts can leave ffmpeg with ~0 bytes of
// PCM before its stdin is closed — it still exits 0 and writes a header-only
// file, which the transcription server then fails to do anything with.
const MIN_CLIP_BYTES = 1024;

export function hasMeaningfulAudio(filePath: string): boolean {
  try {
    return statSync(filePath).size >= MIN_CLIP_BYTES;
  } catch {
    return false;
  }
}

export interface SaveClipsOptions {
  // Clips another part of the recorder is still finalizing.
  skip?: ReadonlySet<string>;
  // Once aborted no more uploads start, and one in progress is no longer
  // waited for: it carries on, and its clip keeps its file until it is stored.
  signal?: AbortSignal;
}

// Clips saveUnsavedClips is uploading, including any it stopped waiting for,
// so a second call never uploads the same clip at the same time.
const uploading = new Set<string>();

// Saves every clip of the run that is not stored yet: one interrupted by a
// crash, one whose upload failed, or one left `recording` because the database
// was unreachable when it finished. A clip with no usable local file is
// discarded unless its upload already failed, which keeps that failure on
// record. runId null saves every run's clips, for a session that has closed
// (markSegmentReady still saves a late clip, or refuses it for good and the
// upload and file are deleted); it discards no clip, but a clip left
// `recording` with no usable audio becomes a gap, and files too short to
// hold audio are deleted. Returns the number of the session's clips.
export async function saveUnsavedClips(
  sessionId: string,
  runId: string | null,
  sessionDir: string,
  { skip, signal }: SaveClipsOptions = {},
): Promise<number> {
  // Taken before the database is read: a clip whose upload finishes meanwhile
  // would still be listed as `recording` with its file gone, and be discarded.
  const busy = new Set([...(skip ?? []), ...uploading]);
  const segments = await getAudioSegmentsForRecovery(sessionId);
  const withAudio: { segment: (typeof segments)[number]; runId: string; audioFile: string }[] = [];
  // Clips without audio first: the session must not close before they are
  // settled, and that needs no storage.
  for (const segment of segments) {
    const segmentRunId = segment.runId;
    if (segmentRunId === null || (runId !== null && segmentRunId !== runId)) continue;
    if (segment.audioStatus === "ready") continue;
    if (busy.has(segment.segmentId)) continue;

    const extension = path.extname(segment.audioObjectKey) || ".ogg";
    const audioFile = `clips/${segment.segmentId}${extension}`;
    const audioPath = path.join(sessionDir, audioFile);
    if (hasMeaningfulAudio(audioPath)) {
      withAudio.push({ segment, runId: segmentRunId, audioFile });
      continue;
    }
    try {
      if (segment.audioStatus === "recording" && runId !== null) {
        await discardAudioSegment(
          sessionId,
          segmentRunId,
          segment.segmentId,
          "Recording was interrupted before a usable clip was written",
        );
      } else if (runId === null) {
        // A closed session's clip still `recording` (left by a run that
        // failed) with no usable audio would hold a later run's barrier
        // forever: it becomes a gap. Its file, too short to hold audio,
        // would only keep the directory forever.
        if (segment.audioStatus === "recording") {
          await markSegmentAudioFailed(
            sessionId,
            segmentRunId,
            segment.segmentId,
            LOST_CLIP_MESSAGE,
          );
        }
        await rm(audioPath, { force: true });
      }
    } catch (error) {
      console.error(`[session] could not settle segment ${segment.segmentId}:`, error);
    }
  }

  // completeAudioSegment already retries for about a minute, so once one clip
  // still fails, storage is down: the remaining clips get a single attempt
  // each instead of a minute each, and keep their files for the next try.
  let storageDown = false;
  for (const { segment, runId: segmentRunId, audioFile } of withAudio) {
    if (signal?.aborted) break;
    // Another call took it while this one waited on an earlier clip. If that
    // upload is done, its file is gone too.
    if (uploading.has(segment.segmentId)) continue;
    const audioPath = path.join(sessionDir, audioFile);
    if (!hasMeaningfulAudio(audioPath)) continue;
    uploading.add(segment.segmentId);
    const save = async () => {
      try {
        await completeAudioSegment(
          sessionId,
          segmentRunId,
          audioPath,
          { ...segment, audioFile },
          storageDown ? { retryDelaysMs: [] } : {},
        );
      } catch (error) {
        // Keep going: a clip that still can't be saved keeps its local file.
        storageDown = true;
        console.error(`[session] could not save segment ${segment.segmentId}:`, error);
      } finally {
        uploading.delete(segment.segmentId);
      }
    };
    const upload = save();
    await (signal ? unlessAborted(upload, signal) : upload);
  }
  return segments.length;
}

// Deletes the local clips whose audio is stored or was discarded, and the
// session directory once nothing else is left in it. A clip whose segment is
// still `recording` or `failed` is the only copy of that audio, so it stays.
export async function removeSavedClips(sessionId: string, sessionDir: string): Promise<void> {
  let statuses: Map<string, string>;
  try {
    const segments = await getSegmentAudioStatuses(sessionId);
    statuses = new Map(segments.map((segment) => [segment.segmentId, segment.audioStatus]));
  } catch (error) {
    console.error(`[session] could not check clips of ${sessionId}, keeping them:`, error);
    return;
  }

  const clipsDir = path.join(sessionDir, "clips");
  let files: string[];
  try {
    files = await readdir(clipsDir);
  } catch {
    files = [];
  }

  let kept = 0;
  for (const file of files) {
    const status = statuses.get(path.parse(file).name);
    if (status === "recording" || status === "failed") {
      kept++;
      continue;
    }
    await rm(path.join(clipsDir, file), { force: true });
  }

  if (kept > 0) {
    console.error(`[session] keeping ${kept} unsaved clip(s) in ${clipsDir}`);
    return;
  }
  await rmdir(clipsDir).catch(() => undefined);
  await rmdir(sessionDir).catch(() => undefined);
}
