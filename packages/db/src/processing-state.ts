import { createHash } from "node:crypto";
import type { AudioStatus, TranscriptionStatus } from "./domain.ts";

export interface SegmentProcessingState {
  audioStatus: AudioStatus;
  transcriptionRunId: string | null;
  transcriptionStatus: TranscriptionStatus | null;
}

export type TranscriptionBarrier = "ready" | "waiting" | "failed";

// A clip that will never be transcribed in this run: its audio was never
// saved, or Whisper gave up on it. It is a gap in the transcript.
export function isTranscriptGap(runId: string, segment: SegmentProcessingState): boolean {
  return (
    segment.audioStatus === "failed" ||
    (segment.audioStatus === "ready" &&
      segment.transcriptionRunId === runId &&
      segment.transcriptionStatus === "failed")
  );
}

// "ready" once every clip is terminal. Failed clips are gaps and do not stop
// the recap; the run only fails when clips failed and none were transcribed,
// since there is then nothing to recap.
export function evaluateTranscriptionBarrier(
  runId: string,
  segments: SegmentProcessingState[],
): TranscriptionBarrier {
  let gaps = 0;
  let completed = 0;
  for (const segment of segments) {
    if (isTranscriptGap(runId, segment)) {
      gaps++;
    } else if (segment.audioStatus === "recording") {
      return "waiting";
    } else if (segment.audioStatus === "ready") {
      if (segment.transcriptionRunId !== runId || segment.transcriptionStatus !== "completed") {
        return "waiting";
      }
      completed++;
    }
  }
  return gaps > 0 && completed === 0 ? "failed" : "ready";
}

export interface TranscriptGapClip {
  recordedAt: string;
  endedAt: string | null;
  // An uploaded recording Libby couldn\'t read.
  unread?: boolean;
}

export interface TranscriptGapSummary {
  clips: number;
  // Seconds of audio lost, summed over the clips whose length is known.
  seconds: number;
  // Clips recorded before clip lengths were kept, whose length is unknown.
  unknownLength: number;
  // Clips whose audio storage didn't have when Libby looked for it.
  notFound?: number;
  // How many of those were older than AUDIO_KEEP_DAYS.
  expired?: number;
  // Clips saved after the transcript was made, which nothing tried to transcribe.
  late?: number;
  // Uploaded recordings Libby couldn't read, not counted as clips.
  unread: number;
}

export function summarizeTranscriptGaps(clips: TranscriptGapClip[]): TranscriptGapSummary {
  let seconds = 0;
  let unknownLength = 0;
  const lost = clips.filter((clip) => !clip.unread);
  for (const clip of lost) {
    const start = Date.parse(clip.recordedAt);
    const end = clip.endedAt ? Date.parse(clip.endedAt) : Number.NaN;
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) unknownLength++;
    else seconds += (end - start) / 1000;
  }
  return {
    clips: lost.length,
    seconds: Math.round(seconds),
    unknownLength,
    unread: clips.length - lost.length,
  };
}

// pg-boss ids are uuids, so a job id derived from a stable seed is a sha256
// formatted as an RFC 4122 UUID (version 5 style).
function derivedJobId(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

// The job that tells Discord a run failed gets an id derived from the run, so
// the failure can only ever queue one notice however often it is retried.
export function failureNoticeJobId(runId: string): string {
  return derivedJobId(`processing-run-failure:${runId}`);
}

// The job that posts a finished run's recap link gets an id derived from the
// run, so however many jobs hand it off, only one posts it.
export function recapLinkJobId(runId: string): string {
  return derivedJobId(`processing-run-recap-link:${runId}`);
}

// The job that checks a waiting run again gets an id derived from the job that
// put it to wait, so a redelivered job never starts a second chain of checks.
export function waitingRunJobId(jobId: string): string {
  return derivedJobId(`processing-run-wait:${jobId}`);
}

// Speaker detection waiting for the AI settings or an outage is tried again
// under a job id derived from the job that put it to wait, like a run.
export function waitingSpeakerDetectionJobId(jobId: string): string {
  return derivedJobId(`speaker-detection-wait:${jobId}`);
}

// A clip waiting for the AI settings is checked again under a job id derived
// from the job that put it to wait, so a redelivered job never starts a second
// chain of checks.
export function waitingSegmentJobId(jobId: string): string {
  return derivedJobId(`segment-wait:${jobId}`);
}

// Likewise for a track waiting for the storage.
export function waitingTrackSplitJobId(jobId: string): string {
  return derivedJobId(`track-split-wait:${jobId}`);
}

// The job an admin's retry of a stuck run queues gets an id derived from the
// run and the last progress the admin saw, so submitting the retry twice
// queues one job. A later retry, after the run moved, gets a new id; the
// run's original job id (the run id) is still kept by pg-boss then and would
// be skipped.
export function stuckRunRetryJobId(runId: string, lastProgressMs: number): string {
  return derivedJobId(`processing-run-stuck-retry:${runId}:${Math.floor(lastProgressMs)}`);
}

// Likewise for a stuck room recording's speaker detection: its first job's id
// (the run id) is still kept by pg-boss, so a retry needs its own.
export function stuckSpeakerDetectionRetryJobId(runId: string, lastProgressMs: number): string {
  return derivedJobId(`speaker-detection-stuck-retry:${runId}:${Math.floor(lastProgressMs)}`);
}

// Kept on a clip whose audio came after its session's transcript was made.
// DMs see it; "Transcribe N failed clips" (admins, on the session page)
// picks the clip up.
export const LATE_CLIP_MESSAGE =
  "This clip reached Libby after the transcript was made. Libby saved its audio, so it isn't lost.";
