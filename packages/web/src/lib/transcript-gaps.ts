import type { KeptTexts, TranscriptGapSummary } from "@rainbot/db";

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
// transcription failed for them, most often because their audio is gone, or it
// heard no speech in any clip, most often because the service doesn't work.
export function keptTextNotes({ failed, silent }: KeptTexts): string[] {
  return [...(failed ? [failedNote(failed)] : []), ...(silent ? [silentNote(silent)] : [])];
}

function silentNote(clips: number): string {
  const kept = clips === 1 ? "1 clip keeps" : `${clips} clips keep`;
  return `The transcription service answered, but Libby heard no speech in any clip she sent again, so ${kept} the text from an earlier transcription. Check that the transcription provider and model work (Test connection), then regenerate the transcript.`;
}

function failedNote(clips: number): string {
  const [what, keep, errors] =
    clips === 1
      ? ["1 clip", "it keeps", "its error"]
      : [`${clips} clips`, "they keep", "their errors"];
  return `Libby couldn't transcribe ${what} again, so ${keep} the text from an earlier transcription. The saved audio may be gone; the worker log has ${errors}.`;
}
