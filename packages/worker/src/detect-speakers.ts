import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  clearProcessingRunWait,
  completeSpeakerDetection,
  getSpeakerDetectionTarget,
  pickSamples,
  planClips,
  speakerLabel,
  speakerTimeline,
  type DetectSpeakersJob,
  type DetectedClip,
  type DetectedSpeaker,
  type PlannedClip,
} from "@rainbot/db";
import {
  audioObjectKey,
  getArtifactStorage,
  getAudioStorage,
  speakerSampleObjectKey,
} from "@rainbot/storage";
import { diarizationModel, requestDiarization } from "./diarization.ts";
import { UnrecoverableTaskError } from "./errors.ts";
import {
  embedVoice,
  speakerEmbeddingModel,
  voiceMemoryBudget,
  type SpeakerEmbeddingTarget,
} from "./speaker-embedding.ts";

const run = promisify(execFile);
const CUT_CONCURRENCY = 4;
const CLIP_PADDING = 0.25;
// How much of a voice its embedding hears: its longest turns, up to this many
// seconds (audio.cpp's speaker encoders take at most 30).
const VOICE_SECONDS = 20;

async function ffmpeg(args: string[]): Promise<void> {
  try {
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new UnrecoverableTaskError(`ffmpeg failed: ${stderr || String(error)}`);
  }
}

async function forEachLimit<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await task(items[next++]);
    }),
  );
}

interface NamedClip extends PlannedClip {
  segmentId: string;
}

// Each voice's embedding, for voice memory, from its longest turns joined
// into one WAV. Without a speaker embedding model there are none, and a voice
// that can't be embedded has none; Who's who then leaves it to be named.
async function embedVoices(
  wav: string,
  directory: string,
  voices: { speaker: string; clips: PlannedClip[] }[],
  target: SpeakerEmbeddingTarget | null,
  signal?: AbortSignal,
): Promise<Map<string, number[] | null>> {
  const embeddings = new Map<string, number[] | null>();
  if (!target) return embeddings;
  // One budget for the whole session, so a busy provider costs it minutes at most.
  const budget = voiceMemoryBudget();
  for (const [index, voice] of voices.entries()) {
    const picked: PlannedClip[] = [];
    let seconds = 0;
    for (const clip of voice.clips.toSorted((a, b) => b.end - b.start - (a.end - a.start))) {
      if (seconds >= VOICE_SECONDS) break;
      const end = Math.min(clip.end, clip.start + VOICE_SECONDS - seconds);
      picked.push({ ...clip, end });
      seconds += end - clip.start;
    }
    if (seconds < 1) continue;
    const file = path.join(directory, `voice-${index + 1}.wav`);
    const trims = picked
      .map(
        (clip, n) => `[0:a]atrim=start=${clip.start}:end=${clip.end},asetpts=PTS-STARTPTS[a${n}]`,
      )
      .join(";");
    const inputs = picked.map((_, n) => `[a${n}]`).join("");
    await ffmpeg([
      "-i",
      wav,
      "-filter_complex",
      `${trims};${inputs}concat=n=${picked.length}:v=0:a=1[out]`,
      "-map",
      "[out]",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      file,
    ]);
    embeddings.set(voice.speaker, await embedVoice(file, target, signal, budget));
    await rm(file);
  }
  return embeddings;
}

// Finds who spoke when in a room recording, cuts the recording into one clip
// per turn and hands the clips to the usual transcription jobs. Every upload
// is keyed by the clip's position, so a retry overwrites its own clips and the
// final database write happens once.
export async function detectSpeakers(job: DetectSpeakersJob, signal?: AbortSignal): Promise<void> {
  const target = await getSpeakerDetectionTarget(job.sessionId, job.runId);
  if (!target) return;
  // Before downloading anything, so a session waiting for the settings or an
  // outage costs a query each time it looks.
  const model = await diarizationModel(target.campaignId);
  // Past the settings, any outage and any busy hold: the run is working again,
  // not held, so a job lost during the long attempt below shows as stuck on
  // the failures page. A provider still coming back from an outage keeps the
  // wait until diarization answers, so a request that fails again doesn't
  // restart the outage's give-up clock (heldTooLong).
  let waiting = target.waitingFor !== null;
  if (waiting && !model.recovering) {
    await clearProcessingRunWait(target.runId);
    waiting = false;
  }

  const directory = await mkdtemp(path.join(tmpdir(), "rainbot-room-"));
  try {
    const original = path.join(
      directory,
      `original${path.extname(target.recordingObjectKey) || ".audio"}`,
    );
    await getAudioStorage().downloadFile(target.recordingObjectKey, original);
    const wav = path.join(directory, "audio.wav");
    await ffmpeg(["-i", original, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
    await rm(original);

    const started = Date.now();
    const turns = await requestDiarization(wav, model, signal);
    if (waiting) await clearProcessingRunWait(target.runId);
    console.log(
      `[speakers] session ${target.sessionId}: ${new Set(turns.map((t) => t.speaker)).size} speakers, ` +
        `${turns.length} turns in ${Math.round((Date.now() - started) / 1000)}s`,
    );

    const clips: NamedClip[] = planClips(turns).map((clip, index) => ({
      ...clip,
      segmentId: `turn-${String(index + 1).padStart(5, "0")}`,
    }));

    // Speakers are numbered by how much they talked, so Speaker 1 is
    // usually the GM.
    const talk = new Map<string, number>();
    for (const clip of clips) {
      talk.set(clip.speaker, (talk.get(clip.speaker) ?? 0) + clip.end - clip.start);
    }
    const ranked = [...talk.entries()].toSorted((a, b) => b[1] - a[1]);
    const embeddings = await embedVoices(
      wav,
      directory,
      ranked.map(([speaker]) => ({ speaker, clips: clips.filter((c) => c.speaker === speaker) })),
      await speakerEmbeddingModel(target.campaignId),
      signal,
    );
    const labels = new Map(ranked.map(([speaker], index) => [speaker, speakerLabel(index + 1)]));

    const speakers: DetectedSpeaker[] = ranked.map(([speaker, seconds], index) => {
      const own = clips.filter((clip) => clip.speaker === speaker);
      return {
        label: speakerLabel(index + 1),
        position: index + 1,
        talkSeconds: Math.round(seconds),
        turns: speakerTimeline(own),
        samples: pickSamples(own).map((clip) => clip.segmentId),
        embedding: embeddings.get(speaker) ?? null,
      };
    });
    const samples = new Set(speakers.flatMap((speaker) => speaker.samples));

    const detected: DetectedClip[] = [];
    await forEachLimit(clips, CUT_CONCURRENCY, async (clip) => {
      signal?.throwIfAborted();
      const file = path.join(directory, `${clip.segmentId}.ogg`);
      await ffmpeg([
        // A little either side, so Whisper hears the first and last words
        // whole; turn boundaries sit right on the speech.
        "-ss",
        String(Math.max(0, clip.start - CLIP_PADDING)),
        "-to",
        String(clip.end + CLIP_PADDING),
        "-i",
        wav,
        "-c:a",
        "libopus",
        "-b:a",
        "32k",
        file,
      ]);
      const objectKey = audioObjectKey(target.sessionId, clip.segmentId, file);
      await getAudioStorage().uploadFile(objectKey, file, "audio/ogg");
      // The audio bucket forgets clips after a while; samples stay for the
      // Who's who page.
      if (samples.has(clip.segmentId)) {
        await getArtifactStorage().uploadFile(
          speakerSampleObjectKey(target.campaignId, target.sessionId, clip.segmentId),
          file,
          "audio/ogg",
        );
      }
      await rm(file);
      const position = ranked.findIndex(([speaker]) => speaker === clip.speaker) + 1;
      detected.push({
        segmentId: clip.segmentId,
        audioObjectKey: objectKey,
        timestamp: new Date(target.startedAt.getTime() + clip.start * 1000).toISOString(),
        endedAt: new Date(target.startedAt.getTime() + clip.end * 1000).toISOString(),
        label: labels.get(clip.speaker) ?? speakerLabel(position),
        username: `Speaker ${position}`,
      });
    });

    detected.sort((a, b) => a.segmentId.localeCompare(b.segmentId));
    await completeSpeakerDetection(target.sessionId, target.runId, speakers, detected);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
