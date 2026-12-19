import { createHash } from "node:crypto";
import type { AudioStatus, TranscriptionStatus } from "./domain.ts";

export interface SegmentProcessingState {
  audioStatus: AudioStatus;
  transcriptionRunId: string | null;
  transcriptionStatus: TranscriptionStatus | null;
}

export type TranscriptionBarrier = "ready" | "waiting" | "failed";

export function evaluateTranscriptionBarrier(
  runId: string,
  segments: SegmentProcessingState[],
): TranscriptionBarrier {
  if (
    segments.some(
      (segment) =>
        segment.audioStatus === "failed" ||
        (segment.audioStatus === "ready" &&
          segment.transcriptionRunId === runId &&
          segment.transcriptionStatus === "failed"),
    )
  ) {
    return "failed";
  }

  const unfinished = segments.some(
    (segment) =>
      segment.audioStatus === "recording" ||
      (segment.audioStatus === "ready" &&
        (segment.transcriptionRunId !== runId || segment.transcriptionStatus !== "completed")),
  );
  return unfinished ? "waiting" : "ready";
}

// The job that tells Discord a run failed gets an id derived from the run, so
// the failure can only ever queue one notice however often it is retried.
export function failureNoticeJobId(runId: string): string {
  const hex = createHash("sha256").update(`processing-run-failure:${runId}`).digest("hex");
  // Format as an RFC 4122 UUID (version 5 style) because pg-boss ids are uuids.
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}
