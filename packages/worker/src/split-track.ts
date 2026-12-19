import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  completeTrackSplit,
  getTrackSplitTarget,
  planClips,
  type SplitTrackJob,
  type TrackClip,
} from "@rainbot/db";
import { audioObjectKey, getAudioStorage } from "@rainbot/storage";
import {
  CUT_CONCURRENCY,
  cutClip,
  ffmpeg,
  FfmpegError,
  forEachLimit,
  paddedSpan,
  toWav,
} from "./clip-audio.ts";
import { TrackSplitStepError, UnrecoverableTaskError } from "./errors.ts";
import { parseSilences, silenceDetectFilter, speechSpans } from "./silence.ts";

// 16 kHz mono 16-bit samples, as toWav writes them.
const WAV_BYTES_PER_SECOND = 16_000 * 2;
const WAV_HEADER_BYTES = 44;
// The shortest sound kept as speech.
export const TRACK_MIN_SPEECH_SECONDS = 0.15;

// Only a track ffmpeg read to the end and refused is unrecoverable (a gap at
// once). Every other ffmpeg failure, a killed process or a full disk while
// decoding included, is retried.
async function retryableStep<T>(
  step: "decode" | "silencedetect" | "cut",
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (step === "decode" && error instanceof FfmpegError && error.mediaFailure) throw error;
    if (error instanceof UnrecoverableTaskError) throw new TrackSplitStepError(step, error);
    throw error;
  }
}

// Cuts one uploaded per-player track into speech clips and hands them to the
// usual transcription jobs, each dated by where it starts in the track, so
// lines from different players interleave in the order they were said.
// Whisper given the whole track joins a speaker's lines across long silences
// and dates the joined text by its first line. Clip keys follow their place
// in the track, so a retry overwrites its own uploads, and the database
// write happens once.
export async function splitTrack(job: SplitTrackJob, signal?: AbortSignal): Promise<void> {
  const target = await getTrackSplitTarget(job);
  if (!target) return;

  const directory = await mkdtemp(path.join(tmpdir(), "rainbot-track-"));
  try {
    const original = path.join(
      directory,
      `original${path.extname(target.audioObjectKey) || ".audio"}`,
    );
    await getAudioStorage().downloadFile(target.audioObjectKey, original);
    const wav = path.join(directory, "audio.wav");
    await retryableStep("decode", () => toWav(original, wav));
    await rm(original);

    const duration = Math.max(
      0,
      ((await stat(wav)).size - WAV_HEADER_BYTES) / WAV_BYTES_PER_SECOND,
    );
    const log = await retryableStep("silencedetect", () =>
      ffmpeg(["-i", wav, "-af", silenceDetectFilter(), "-f", "null", "-"], "info"),
    );
    const turns = speechSpans(parseSilences(log, duration), duration).map((span) => ({
      ...span,
      speaker: target.userId,
    }));
    // The same clip rules as a room recording, a speaker's lines a moment
    // apart sharing a clip of at most 30 seconds, but only near-instant
    // sounds are dropped: a track is silent between its player's lines, so
    // a short span is a word like a dice roll's "10.", not detection noise.
    const clips = planClips(turns, { minLength: TRACK_MIN_SPEECH_SECONDS }).map((clip, index) => ({
      ...clip,
      segmentId: `${target.segmentId}-${String(index + 1).padStart(5, "0")}`,
    }));
    console.log(
      `[tracks] session ${target.sessionId} track ${target.segmentId}: ` +
        `${clips.length} clips from ${Math.round(duration)}s`,
    );

    const startMs = new Date(target.recordedAt).getTime();
    const cut: TrackClip[] = [];
    await forEachLimit(clips, CUT_CONCURRENCY, async (clip) => {
      signal?.throwIfAborted();
      const file = path.join(directory, `${clip.segmentId}.ogg`);
      await retryableStep("cut", () => cutClip(wav, clip, file));
      const objectKey = audioObjectKey(target.sessionId, clip.segmentId, file);
      await getAudioStorage().uploadFile(objectKey, file, "audio/ogg");
      await rm(file);
      // Dated by where its audio starts, since Whisper's times count from
      // there, so a line's time is when it was said.
      const span = paddedSpan(clip);
      cut.push({
        segmentId: clip.segmentId,
        audioObjectKey: objectKey,
        timestamp: new Date(startMs + span.start * 1000).toISOString(),
        endedAt: new Date(startMs + Math.min(span.end, duration) * 1000).toISOString(),
      });
    });
    cut.sort((a, b) => a.segmentId.localeCompare(b.segmentId));

    if (await completeTrackSplit(job, cut)) {
      // Its clips hold all of its speech now.
      await getAudioStorage()
        .deleteObjects([target.audioObjectKey])
        .catch((error: unknown) =>
          console.error(`[tracks] could not remove split track ${target.audioObjectKey}:`, error),
        );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
