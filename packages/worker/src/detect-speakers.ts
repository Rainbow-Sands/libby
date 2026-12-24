import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  completeSpeakerDetection,
  endStorageHold,
  getKeptAnswer,
  getSpeakerDetectionTarget,
  keepAnswer,
  pickSamples,
  planClips,
  speakerLabel,
  speakerTimeline,
  describeMissingRecording,
  ROOM_RECORDING_UNREADABLE,
  type DetectSpeakersJob,
  type DetectedClip,
  type DetectedSpeaker,
  type KeptAnswer,
  type PlannedClip,
} from "@rainbot/db";
import {
  audioObjectKey,
  getArtifactStorage,
  getAudioStorage,
  speakerSampleObjectKey,
} from "@rainbot/storage";
import {
  CUT_CONCURRENCY,
  cutClip,
  ffmpeg,
  FfmpegError,
  ffmpegStep,
  forEachLimit,
  toWav,
} from "./clip-audio.ts";
import { onceDatabaseAnswers } from "./database-outage.ts";
import { diarizationModel, requestDiarization } from "./diarization.ts";
import { RoomRecordingError } from "./errors.ts";
import {
  embedVoice,
  speakerEmbeddingModel,
  voiceMemoryBudget,
  type SpeakerEmbeddingTarget,
} from "./speaker-embedding.ts";
import { useStorage } from "./storage-outage.ts";

// How much of a voice its embedding hears: its longest turns, up to this many
// seconds (audio.cpp's speaker encoders take at most 30).
const VOICE_SECONDS = 20;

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
    const args = [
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
    ];
    await ffmpegStep("voice", () => ffmpeg(args, { signal }));
    embeddings.set(voice.speaker, await embedVoice(file, target, signal, budget));
    await rm(file);
  }
  return embeddings;
}

// A clip's name says where it starts and ends (in ms), and with the recording that
// is all its sound depends on. So a detection that lost its job but still works,
// with other turns, never writes its audio over the clips of the one that is stored.
export function turnId(position: number, { start, end }: { start: number; end: number }): string {
  const [from, to] = [start, end].map((seconds) => Math.round(seconds * 1000));
  return `turn-${String(position).padStart(5, "0")}-${from}-${to}`;
}

// Finds who spoke when in a room recording, cuts the recording into one clip
// per turn and hands the clips to the usual transcription jobs. Every upload
// is keyed by the clip's place (turnId), so a retry overwrites its own clips and the
// final database write happens once.
export async function detectSpeakers(job: DetectSpeakersJob, signal?: AbortSignal): Promise<void> {
  const target = await getSpeakerDetectionTarget(job.sessionId, job.runId);
  if (!target) return;
  // Before downloading anything, so a session waiting for the settings or an
  // outage costs a query each time it looks.
  const kept = await getKeptAnswer(target.runId, "detecting");
  const model = kept ? null : await diarizationModel(target.campaignId);

  let answer: KeptAnswer | null = null;
  const directory = await mkdtemp(path.join(tmpdir(), "rainbot-room-"));
  try {
    const original = path.join(
      directory,
      `original${path.extname(target.recordingObjectKey) || ".audio"}`,
    );
    const storage = getAudioStorage();
    await useStorage(storage, "read", target.recordingObjectKey, () =>
      storage.downloadFile(target.recordingObjectKey, original),
    ).catch(async (error: unknown) => {
      if (!(await storage.isMissing(error))) throw error;
      const message = await describeMissingRecording(target.sessionId, storage.bucket);
      throw new RoomRecordingError(message, error);
    });
    // The model can take hours, which don't count as waiting for the storage.
    if (!kept) await endStorageHold(target.runId);
    const wav = path.join(directory, "audio.wav");
    await ffmpegStep("decode", () => toWav(original, wav, { signal })).catch((error: unknown) => {
      // Any other failure is one a retry may fix (ffmpegStep).
      if (!(error instanceof FfmpegError)) throw error;
      throw new RoomRecordingError(ROOM_RECORDING_UNREADABLE, error);
    });
    await rm(original);

    const started = Date.now();
    const turns = model ? await requestDiarization(wav, model, signal) : (kept?.turns ?? []);
    answer = { step: "detecting", turns, embeddings: kept?.embeddings ?? null };
    console.log(
      `[speakers] session ${target.sessionId}: ${new Set(turns.map((t) => t.speaker)).size} speakers, ` +
        `${turns.length} turns in ${Math.round((Date.now() - started) / 1000)}s`,
    );

    const clips: NamedClip[] = planClips(turns).map((clip, index) => ({
      ...clip,
      segmentId: turnId(index + 1, clip),
    }));

    // Speakers are numbered by how much they talked, so Speaker 1 is
    // usually the GM.
    const talk = new Map<string, number>();
    for (const clip of clips) {
      talk.set(clip.speaker, (talk.get(clip.speaker) ?? 0) + clip.end - clip.start);
    }
    const ranked = [...talk.entries()].toSorted((a, b) => b[1] - a[1]);
    const embeddings = answer.embeddings
      ? new Map(answer.embeddings)
      : await embedVoices(
          wav,
          directory,
          ranked.map(([speaker]) => ({
            speaker,
            clips: clips.filter((c) => c.speaker === speaker),
          })),
          await speakerEmbeddingModel(target.campaignId),
          signal,
        );
    answer.embeddings = [...embeddings];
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
      await ffmpegStep("cut", () => cutClip(wav, clip, file, signal));
      const objectKey = audioObjectKey(target.sessionId, clip.segmentId, file);
      await useStorage(storage, "write", objectKey, () =>
        storage.uploadFile(objectKey, file, "audio/ogg"),
      );
      // The audio bucket forgets clips after a while; samples stay for the
      // Who's who page.
      if (samples.has(clip.segmentId)) {
        const sampleStorage = getArtifactStorage();
        const sampleKey = speakerSampleObjectKey(
          target.campaignId,
          target.sessionId,
          clip.segmentId,
        );
        await useStorage(sampleStorage, "write", sampleKey, () =>
          sampleStorage.uploadFile(sampleKey, file, "audio/ogg"),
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
    await onceDatabaseAnswers(() =>
      completeSpeakerDetection(target.sessionId, target.runId, speakers, detected),
    );
  } catch (error) {
    // The server may have taken hours over it.
    if (answer) {
      const answered = answer;
      await onceDatabaseAnswers(() => keepAnswer(target.runId, answered)).catch(
        (keepError: unknown) =>
          console.error(`[speakers] could not keep the turns of ${target.sessionId}:`, keepError),
      );
    }
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
