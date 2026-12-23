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
import { createSaveLimit, unlessAborted, type SaveLimit } from "./save-limit.ts";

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
  // Clips another part of the recorder is still finalizing (busyClips).
  skip?: ReadonlySet<string>;
  // How long to wait for the uploads, by default a limit of its own. After
  // that they carry on in the background, every clip still getting its try:
  // one left `recording` with nobody uploading it would hold the transcript
  // until the next restart.
  limit?: SaveLimit;
  // The pass over closed sessions' clips this call is part of.
  pass?: RetryPass;
}

// A pass that tries many clips once each and comes back later for the rest.
// It is over once several tries in a row failed (storage or the database is
// down, and every further try would fail too), or when the bot shuts down.
export class RetryPass {
  static readonly FAILURES_IN_A_ROW = 5;
  #failures = 0;
  readonly #stop: AbortSignal | undefined;

  constructor(stop?: AbortSignal) {
    this.#stop = stop;
  }

  get over(): boolean {
    return this.#failures >= RetryPass.FAILURES_IN_A_ROW || this.#stop?.aborted === true;
  }

  succeeded(): void {
    if (!this.over) this.#failures = 0;
  }

  failed(): void {
    this.#failures++;
  }

  // Storage hangs: waiting for it again at every session would take hours.
  giveUp(): void {
    this.#failures = RetryPass.FAILURES_IN_A_ROW;
  }
}

// In a new order each time, so a few clips that can never be saved don't end
// every pass before the others had their turn.
export function shuffled<T>(items: readonly T[]): T[] {
  return items
    .map((item) => ({ item, order: Math.random() }))
    .toSorted((a, b) => a.order - b.order)
    .map(({ item }) => item);
}

const UPLOADS_AT_ONCE = 4;

// Clips (by segment id) this process is recording, encoding or uploading, in
// any session, including uploads nobody waits for any more. Callers of
// saveUnsavedClips pass it as skip, so none is read half-written. The clips
// saveUnsavedClips uploads or is about to join it, so a second call never
// uploads the same clip.
export const busyClips = new Set<string>();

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
  { skip, limit, pass }: SaveClipsOptions = {},
): Promise<number> {
  // Taken before the database is read: a clip whose upload finishes meanwhile
  // would still be listed as `recording` with its file gone, and be discarded.
  const busy = new Set([...(skip ?? []), ...busyClips]);
  const segments = await getAudioSegmentsForRecovery(sessionId);
  type QueuedClip = { segment: (typeof segments)[number]; runId: string; audioFile: string };
  let queue: QueuedClip[] = [];
  // Clips without audio first: the session must not close before they are
  // settled, and that needs no storage.
  for (const segment of segments) {
    const segmentRunId = segment.runId;
    if (segmentRunId === null || (runId !== null && segmentRunId !== runId)) continue;
    if (segment.audioStatus === "ready") continue;
    if (busy.has(segment.segmentId) || busyClips.has(segment.segmentId)) continue;

    const extension = path.extname(segment.audioObjectKey) || ".ogg";
    const audioFile = `clips/${segment.segmentId}${extension}`;
    const audioPath = path.join(sessionDir, audioFile);
    if (hasMeaningfulAudio(audioPath)) {
      busyClips.add(segment.segmentId);
      queue.push({ segment, runId: segmentRunId, audioFile });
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

  // completeAudioSegment has its own retries, so once one clip still fails,
  // storage is down: the clips after it get a single attempt each, and keep
  // their files for the next try.
  let storageDown = pass !== undefined;
  if (pass) {
    // First the clips still `recording`: they hold up their session's transcript.
    const { recording = [], rest = [] } = Object.groupBy(shuffled(queue), ({ segment }) =>
      segment.audioStatus === "recording" ? "recording" : "rest",
    );
    queue = [...recording, ...rest];
  }
  const waiting = limit ?? createSaveLimit();
  const uploadQueued = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { segment, runId: segmentRunId, audioFile } = next;
      if (pass?.over) {
        busyClips.delete(segment.segmentId);
        continue;
      }
      try {
        await completeAudioSegment(
          sessionId,
          segmentRunId,
          path.join(sessionDir, audioFile),
          { ...segment, audioFile },
          {
            ...(storageDown ? { retryDelaysMs: [] } : {}),
            ...(segment.audioStatus === "failed" ? { alreadyFailed: true } : {}),
          },
        );
        waiting.saved();
        pass?.succeeded();
      } catch (error) {
        // Keep going: a clip that still can't be saved keeps its local file.
        storageDown = true;
        pass?.failed();
        console.error(`[session] could not save segment ${segment.segmentId}:`, error);
      } finally {
        busyClips.delete(segment.segmentId);
      }
    }
  };
  const uploads = Array.from({ length: Math.min(UPLOADS_AT_ONCE, queue.length) }, uploadQueued);
  await unlessAborted(Promise.all(uploads), waiting.signal);
  if (waiting.signal.aborted) pass?.giveUp();
  if (!limit) waiting.stop();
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
