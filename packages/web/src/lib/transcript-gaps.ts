import type { TranscriptGapSummary } from "@rainbot/db";

// "3 clips (about 4 minutes)": how much of a partial transcript is missing.
export function describeGaps(gaps: TranscriptGapSummary): string {
  const clips = `${gaps.clips} ${gaps.clips === 1 ? "clip" : "clips"}`;
  if (gaps.unknownLength === gaps.clips) return clips;
  const minutes = Math.round(gaps.seconds / 60);
  const length = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  // Some clips' lengths are unknown, so the known total is only a floor.
  if (gaps.unknownLength > 0) return minutes < 1 ? clips : `${clips} (at least ${length})`;
  return `${clips} (${minutes < 1 ? "under a minute" : `about ${length}`})`;
}

// The sentence after "Partial transcript." on a session with gaps.
export function partialTranscriptNote(gaps: TranscriptGapSummary): string {
  return `Libby couldn't transcribe ${describeGaps(gaps)}, so the transcript and recap may miss what was said then.`;
}

// Tells site admins that some clips have older text than the rest: the last
// transcription got nothing for them, most often because their audio is gone.
export function keptTextNote(clips: number): string {
  const [what, keep, errors] =
    clips === 1
      ? ["1 clip", "it keeps", "its error"]
      : [`${clips} clips`, "they keep", "their errors"];
  return `Libby couldn't transcribe ${what} again, so ${keep} the text from an earlier transcription. The saved audio may be gone; the worker log has ${errors}.`;
}
