import type { KeptResults, KeptTexts, SessionGapSummary, TranscriptGapSummary } from "@rainbot/db";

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

// What a finished or failed session's page says is missing, in one note: gaps,
// clips the Discord bot couldn't put in the session, and players whose recording
// is gone. Everyone who can open the session reads it, so of the bot's clips it
// says neither why nor where they are.
export function missingAudioNote(
  gaps: SessionGapSummary | null,
  unusedClips: number | null,
  kept: KeptResults,
): string | null {
  const notes = [clipsNote(gaps, unusedClips, kept), goneTracksNote(gaps?.goneTracks ?? [], kept)];
  return notes.filter(Boolean).join(" ") || null;
}

function clipsNote(
  gaps: TranscriptGapSummary | null,
  unusedClips: number | null,
  kept: KeptResults,
): string | null {
  if (!gaps?.clips && !unusedClips) return null;
  const others = `${unusedClips} ${unusedClips === 1 ? "other" : "others"}`;
  const clips = `${unusedClips} ${unusedClips === 1 ? "clip" : "clips"}`;
  const missing = !gaps?.clips
    ? `Libby couldn't use ${clips} from this session`
    : `Libby couldn't transcribe ${describeGaps(gaps)}` +
      (unusedClips ? ` and couldn't use ${others}` : "");
  if (kept.hasTranscript) {
    return `${missing}, so the transcript and recap may miss what was said then.`;
  }
  // Some old sessions have a recap though their transcript has no lines.
  return kept.hasRecap ? `${missing}.` : `${missing}. There is no transcript or recap.`;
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

const NAMES = new Intl.ListFormat("en-GB", { type: "conjunction" });

type GoneTracks = SessionGapSummary["goneTracks"];

// Whose recordings: "Morgan's recording", "the recordings of Morgan and Pip",
// and "one player's recording" for those without a name.
function goneRecordings(players: GoneTracks): { what: string; who: string }[] {
  const names = [...new Set(players.filter((name) => name !== null))];
  return [
    ...(names.length === 1 ? [{ what: `${names[0]}'s recording`, who: names[0]! }] : []),
    ...(names.length > 1
      ? [{ what: `the recordings of ${NAMES.format(names)}`, who: "they" }]
      : []),
    ...(players.includes(null) ? [{ what: "one player's recording", who: "they" }] : []),
  ];
}

function joinGone(
  players: GoneTracks,
  sentence: (gone: { what: string; who: string }) => string,
): string | null {
  return goneRecordings(players).map(sentence).join(" ") || null;
}

// Whose whole track is gone from storage, or null when none is. A whole player
// is missing then, so they are named, and so is what of the session misses
// them: one that failed may have no transcript or recap for that.
export function goneTracksNote(
  players: GoneTracks,
  { hasTranscript, hasRecap }: KeptResults,
): string | null {
  const from = hasRecap ? "the transcript and recap" : "the transcript";
  return joinGone(players, ({ what, who }) =>
    hasTranscript
      ? `Libby no longer has ${what}, so what ${who} said is missing from ${from}.`
      : `Libby no longer has ${what}.`,
  );
}

// The same before a transcript and recap are written without them.
export function willMissTracksNote(players: GoneTracks): string | null {
  return joinGone(
    players,
    ({ what, who }) =>
      `Libby no longer has ${what}, so what ${who} said will be missing from the transcript and recap.`,
  );
}

// The same when that left nothing of the session to transcribe.
export function nothingLeftReason(players: GoneTracks): string {
  const [first, ...rest] = goneRecordings(players).map(({ what }) => what);
  return [
    `Libby couldn't transcribe any of this session's audio, and she no longer has ${first}.`,
    ...rest.map((what) => `Libby no longer has ${what}.`),
  ].join(" ");
}
