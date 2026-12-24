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
  ffmpegStep,
  forEachLimit,
  paddedSpan,
  toWav,
} from "./clip-audio.ts";
import { TrackGoneError } from "./errors.ts";
import { useStorage } from "./storage-outage.ts";
import {
  SILENCE_NOISE_DB,
  cutLevel,
  measureBlocks,
  parseSilences,
  silenceDetectFilter,
  speechSpans,
} from "./silence.ts";

// 16 kHz mono 16-bit samples, as toWav writes them.
const WAV_BYTES_PER_SECOND = 16_000 * 2;
const WAV_HEADER_BYTES = 44;
// The shortest sound kept as speech.
export const TRACK_MIN_SPEECH_SECONDS = 0.15;
// A lower level than the usual one is given up when it gives more than this many times as
// much to transcribe, and more than this many seconds: then it is mostly music or other
// sounds behind the voice.
const MAX_TIMES_USUAL = 7;
const ALWAYS_ALLOWED_SECONDS = 600;

type Clips = ReturnType<typeof planClips>;

// Where a track is cut: at `lowest`, unless that is too much beside what the usual level
// gives; `tooMuch` then has the seconds of both. When the usual level gives nothing, the
// player would be missing altogether, so there is no limit. The same track always gives
// the same clips.
export async function findTrackClips(
  wav: string,
  duration: number,
  lowest: number,
  signal?: AbortSignal,
): Promise<{ level: number; clips: Clips; tooMuch?: { usual: number; lower: number } }> {
  const cutAt = async (level: number) => {
    const log = await ffmpegStep("silencedetect", () =>
      ffmpeg(["-i", wav, "-af", silenceDetectFilter(level), "-f", "null", "-"], {
        loglevel: "info",
        signal,
      }),
    );
    const turns = speechSpans(parseSilences(log, duration), duration);
    // The same clip rules as a room recording, a speaker's lines a moment
    // apart sharing a clip of at most 30 seconds, but only near-instant
    // sounds are dropped: a track is silent between its player's lines, so
    // a short span is a word like a dice roll's "10.", not detection noise.
    const clips = planClips(
      turns.map((span) => ({ ...span, speaker: "" })),
      { minLength: TRACK_MIN_SPEECH_SECONDS },
    );
    return { level, clips };
  };
  const usual = await cutAt(SILENCE_NOISE_DB);
  if (lowest >= SILENCE_NOISE_DB) return usual;
  const lower = await cutAt(lowest);
  const seconds = { usual: transcribed(usual.clips), lower: transcribed(lower.clips) };
  return usual.clips.length > 0 &&
    seconds.lower > ALWAYS_ALLOWED_SECONDS &&
    seconds.lower > MAX_TIMES_USUAL * seconds.usual
    ? { ...usual, tooMuch: seconds }
    : lower;
}

const transcribed = (clips: Clips) =>
  Math.round(clips.map(paddedSpan).reduce((seconds, { start, end }) => seconds + end - start, 0));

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
    const storage = getAudioStorage();
    await useStorage(storage, "read", target.audioObjectKey, () =>
      storage.downloadFile(target.audioObjectKey, original),
    ).catch(async (error: unknown) => {
      throw (await storage.isMissing(error)) ? new TrackGoneError(error) : error;
    });
    const wav = path.join(directory, "audio.wav");
    await ffmpegStep("decode", () => toWav(original, wav, { signal }));
    await rm(original);

    const duration = Math.max(
      0,
      ((await stat(wav)).size - WAV_HEADER_BYTES) / WAV_BYTES_PER_SECOND,
    );
    // Tried twice, so that one bad read doesn't cost a quiet voice its words. What still
    // can't be measured is cut at the usual level. When the job is being stopped, the
    // next ffmpeg says so.
    const measure = async () => cutLevel(await measureBlocks(wav, signal));
    const lowest = await measure()
      .catch(measure)
      .catch((error: unknown) => {
        if (!signal?.aborted) {
          console.error(`[tracks] could not measure track ${target.segmentId}:`, error);
        }
        return SILENCE_NOISE_DB;
      });
    const found = await findTrackClips(wav, duration, lowest, signal);
    if (found.tooMuch) {
      console.log(
        `[tracks] session ${target.sessionId} track ${target.segmentId}: ${lowest} dB gives ` +
          `${found.tooMuch.lower}s to transcribe and ${SILENCE_NOISE_DB} dB ` +
          `${found.tooMuch.usual}s, so it is cut at ${SILENCE_NOISE_DB} dB`,
      );
    }
    const clips = found.clips.map((clip, index) => ({
      ...clip,
      segmentId: `${target.segmentId}-${String(index + 1).padStart(5, "0")}`,
    }));
    console.log(
      `[tracks] session ${target.sessionId} track ${target.segmentId}: ` +
        `${clips.length} clips from ${Math.round(duration)}s, cut at ${found.level} dB`,
    );

    const startMs = new Date(target.recordedAt).getTime();
    const cut: TrackClip[] = [];
    await forEachLimit(clips, CUT_CONCURRENCY, async (clip) => {
      signal?.throwIfAborted();
      const file = path.join(directory, `${clip.segmentId}.ogg`);
      await ffmpegStep("cut", () => cutClip(wav, clip, file, signal));
      const objectKey = audioObjectKey(target.sessionId, clip.segmentId, file);
      await useStorage(storage, "write", objectKey, () =>
        storage.uploadFile(objectKey, file, "audio/ogg"),
      );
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

    // The track itself stays in storage as long as its clips do.
    await completeTrackSplit(job, cut);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
