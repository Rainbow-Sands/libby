import type {
  BreakingTrack,
  ClipFailures,
  GoneTrack,
  KeptResults,
  KeptTexts,
  SessionGapSummary,
  TranscriptGapSummary,
} from "@rainbot/db";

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
  const notes = [
    clipsNote(gaps, unusedClips, kept),
    breakingTracksNote(gaps?.breakingTracks ?? 0, kept),
    goneTracksNote(gaps?.goneTracks ?? [], kept),
  ];
  return notes.filter(Boolean).join(" ") || null;
}

// Why Libby has no text of a session's missing clips, when one reason holds for
// all of them. Those that expired are among the ones not found.
function clipsGone(gaps: TranscriptGapSummary): string {
  if (gaps.expired === gaps.clips) return "Libby no longer has the audio of";
  if (gaps.notFound === gaps.clips) return "Libby couldn't find the audio of";
  return gaps.late ? "Libby hasn't transcribed" : "Libby couldn't transcribe";
}

function clipsNote(
  gaps: SessionGapSummary | null,
  unusedClips: number | null,
  kept: KeptResults,
): string | null {
  if (gaps && gaps.unread > 0) return unreadNote(gaps, kept);
  if (!gaps?.clips && !unusedClips) return null;
  if (gaps?.transcribed) {
    const { transcribed, transcribedLength: length } = gaps;
    if (gaps.late && length) {
      // Nothing has tried the late ones, and she has the words of the others.
      const rest = {
        ...gaps,
        clips: gaps.clips - transcribed,
        seconds: gaps.seconds - length.seconds,
        unknownLength: gaps.unknownLength - length.unknownLength,
        transcribed: 0,
      };
      const others = describeGaps({ ...gaps, ...length, clips: transcribed });
      const [another, are] =
        transcribed === 1
          ? [`Another ${others.slice(2)}`, "isn't"]
          : [`Another ${others}`, "aren't"];
      return `${clipsNote(rest, unusedClips, kept)} ${another} ${are} in the transcript yet either.`;
    }
    // Libby has the words of some, so "couldn't transcribe" isn't true of all.
    const missing = `${describeGaps(gaps)} ${gaps.clips === 1 ? "isn't" : "aren't"} in the transcript yet`;
    const effect = kept.hasTranscript
      ? `, so ${whatIsKept(kept)} may miss what was said then.`
      : ".";
    return [missing + effect, clipsNote(null, unusedClips, kept)].filter(Boolean).join(" ");
  }
  const others = `${unusedClips} ${unusedClips === 1 ? "other" : "others"}`;
  const clips = `${unusedClips} ${unusedClips === 1 ? "clip" : "clips"}`;
  const missing = !gaps?.clips
    ? `Libby couldn't use ${clips} from this session`
    : `${clipsGone(gaps)} ${describeGaps(gaps)}` +
      (unusedClips ? ` and couldn't use ${others}` : "");
  if (kept.hasTranscript) {
    return `${missing}, so ${whatIsKept(kept)} may miss what was said then.`;
  }
  // Some old sessions have a recap though their transcript has no lines.
  return kept.hasRecap ? `${missing}.` : `${missing}. There is no transcript or recap.`;
}

// The recordings on which the conversion crashes or never ends, or null when there
// are none. `unread` counts others that she couldn't read, to say in the same sentence.
export function breakingTracksNote(count: number, kept: KeptResults, unread = 0): string | null {
  if (count === 0) return null;
  const others = `, and couldn't read ${unread} ${unread === 1 ? "other" : "others"}`;
  const missing =
    `Libby couldn't prepare ${count} of the uploaded recordings for transcribing` +
    (unread > 0 ? others : "");
  if (!kept.hasTranscript) return `${missing}.`;
  return `${missing}, so what was said in ${count + unread === 1 ? "it" : "them"} is missing from ${whatIsKept(kept)}.`;
}

// The same for recordings she couldn't read. The bot has no part in an upload, so
// there are no unused clips.
function unreadNote(gaps: SessionGapSummary, kept: KeptResults): string {
  const missing = `Libby couldn't read ${gaps.unread} of the uploaded recordings`;
  const what = `, so what was said in ${gaps.unread === 1 ? "it" : "them"} is missing from ${whatIsKept(kept)}`;
  return [
    `${missing}${kept.hasTranscript ? what : ""}.`,
    gaps.clips > 0 &&
      (gaps.transcribed
        ? clipsNote({ ...gaps, unread: 0 }, null, kept)
        : `${clipsGone(gaps).replace("Libby", "She also")} ${describeGaps(gaps)}.`),
    !kept.hasTranscript && !kept.hasRecap && "There is no transcript or recap.",
  ]
    .filter(Boolean)
    .join(" ");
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

export const NAMES = new Intl.ListFormat("en-GB", { type: "conjunction" });

const whatIsKept = ({ hasRecap }: KeptResults) =>
  hasRecap ? "the transcript and recap" : "the transcript";

interface GoneRecordings {
  // "Morgan's recording", "the recordings of Morgan and Pip", and "one player's
  // recording" for those without a name.
  what: string;
  who: string;
  // Libby still has other recordings of the same player.
  partly: boolean;
}

function goneRecordings(tracks: GoneTrack[]): GoneRecordings[] {
  const whole = tracks.filter(({ hasMore }) => !hasMore).map(({ username }) => username);
  const names = [...new Set(whole.filter((name) => name !== null))];
  return [
    ...(names.length === 1
      ? [{ what: `${names[0]}'s recording`, who: names[0]!, partly: false }]
      : []),
    ...(names.length > 1
      ? [{ what: `the recordings of ${NAMES.format(names)}`, who: "they", partly: false }]
      : []),
    ...partlyGoneRecordings(tracks),
    ...namelessRecordings(tracks.filter(({ username }) => username === null)),
  ];
}

function partlyGoneRecordings(tracks: GoneTrack[]): GoneRecordings[] {
  const counts = new Map<string, number>();
  for (const { username, hasMore } of tracks) {
    if (hasMore && username !== null) counts.set(username, (counts.get(username) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => ({
    what: `${count === 1 ? "one" : "some"} of ${name}'s recordings`,
    who: name,
    partly: true,
  }));
}

// One sentence for all of them, since nothing tells one from another.
function namelessRecordings(tracks: GoneTrack[]): GoneRecordings[] {
  if (tracks.length === 0) return [];
  const partly = tracks.some(({ hasMore }) => hasMore);
  if (new Set(tracks.map(({ player }) => player)).size > 1) {
    return [{ what: "some of the players' recordings", who: "they", partly: true }];
  }
  return [
    {
      what: partly ? "one of a player's recordings" : "one player's recording",
      who: "they",
      partly,
    },
  ];
}

// Whose recordings are gone from storage, or null when none is: the players are
// named, and so is what of the session misses them. One that failed may have no
// transcript or recap for that.
export function goneTracksNote(tracks: GoneTrack[], kept: KeptResults): string | null {
  const sentences = goneRecordings(tracks).map(({ what, who, partly }) => {
    if (!kept.hasTranscript) return `Libby no longer has ${what}.`;
    const effect = partly
      ? `${whatIsKept(kept)} may miss some of what ${who} said`
      : `what ${who} said is missing from ${whatIsKept(kept)}`;
    return `Libby no longer has ${what}, so ${effect}.`;
  });
  return sentences.join(" ") || null;
}

// The same when that left nothing of the session to transcribe.
export function nothingLeftReason(tracks: GoneTrack[]): string {
  const [first, ...rest] = goneRecordings(tracks).map(({ what }) => what);
  return [
    `Libby couldn't transcribe any of this session's audio, and she no longer has ${first}.`,
    ...rest.map((what) => `Libby no longer has ${what}.`),
  ].join(" ");
}

export const NUMBERS = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

// Whose recordings a run tries again. `partly`: the player has others.
function recordingsOf(tracks: { username: string | null; partly: boolean }[]): string {
  const players = new Map<string, { count: number; partly: boolean }>();
  for (const { username, partly } of tracks) {
    if (username === null) continue;
    players.set(username, { count: (players.get(username)?.count ?? 0) + 1, partly });
  }
  const only = [...players].filter(([, { count, partly }]) => count === 1 && !partly);
  const nameless = tracks.filter(({ username }) => username === null);
  return NAMES.format([
    ...(only.length === 1 ? [`${only[0]![0]}'s recording`] : []),
    ...(only.length > 1 ? [`the recordings of ${NAMES.format(only.map(([name]) => name))}`] : []),
    ...[...players]
      .filter(([, { count, partly }]) => count > 1 || partly)
      .map(([name, { count }]) => {
        const number = count === 1 ? "one" : (NUMBERS[count - 2] ?? count);
        return `${number} of ${name}'s recordings`;
      }),
    ...(nameless.length > 1 ? ["some of the players' recordings"] : []),
    ...(nameless.length === 1
      ? [nameless[0]!.partly ? "one of a player's recordings" : "one player's recording"]
      : []),
  ]);
}

// What a run does when it gets none of the recordings that Libby no longer has or
// couldn't convert: it writes the recap anyway, it leaves everything as it is, or
// neither for certain.
export type IfNoneWorks = "writes" | "nothing" | null;

// It writes for words that no transcript has yet, and tries every failed clip
// again: that may give new words, unless its audio wasn't there the last time.
// Words that are published already are never written up again, so a finished
// session keeps its results without news; one that never finished goes on with
// the words it has.
export function ifNoneWorks(
  finished: boolean,
  clips: Pick<ClipFailures, "retryableClips" | "notFoundClips" | "clipsWithWords">,
  unpublishedText: boolean,
): IfNoneWorks {
  const { retryableClips, notFoundClips, clipsWithWords } = clips;
  if (unpublishedText || notFoundClips < retryableClips) return "writes";
  if (clipsWithWords > 0 && !finished) return "writes";
  return finished && retryableClips === 0 ? "nothing" : null;
}

// What "Run again" does for a per-player session with tracks that were never cut
// into clips, after its question. `unsplit` counts them, those gone from storage
// and those that break the conversion included. `silentAgain` counts the clips without
// words that the run transcribes again too (doubtfulSilence in @rainbot/db).
export function unsplitTracksConfirm(
  unsplit: number,
  tracks: Pick<ClipFailures, "goneTracks" | "breakingTracks">,
  outcome: IfNoneWorks,
  hasRecap: boolean,
  silentAgain = 0,
): string {
  const clips = silentAgain === 1 ? "the clip" : `the ${silentAgain} clips`;
  const listens =
    silentAgain > 0 ? ` She also listens again to ${clips} in which she heard no words.` : "";
  return `${runForTracks(unsplit, tracks, outcome, hasRecap)}${listens} What she has already transcribed stays.`;
}

function runForTracks(
  unsplit: number,
  { goneTracks: gone, breakingTracks: breaking }: Parameters<typeof unsplitTracksConfirm>[1],
  outcome: IfNoneWorks,
  hasRecap: boolean,
): string {
  const writes = "transcribes what's missing, and writes the recap and title.";
  if (gone.length + breaking.length < unsplit) {
    if (breaking.length > 0) {
      return "Libby goes through the recordings that are still missing, transcribes what she can, and writes the recap and title.";
    }
    const looks = gone.length > 0 ? " and looks again for the ones she no longer has" : "";
    return `Libby cuts up the recordings she didn't get to${looks}, ${writes}`;
  }
  const { does, works, them, not } = tryAgain(gone, breaking);
  if (outcome === "writes") return `Libby ${does} again, ${writes}`;
  const again = hasRecap ? " again" : "";
  const otherwise = outcome === "nothing" ? ` If ${not}, nothing changes.` : "";
  return `Libby ${does} again. If ${works}, she transcribes ${them} and writes the recap and title${again}.${otherwise}`;
}

function tryAgain(gone: GoneTrack[], breaking: BreakingTrack[]) {
  if (breaking.length === 0) {
    const does = `looks for ${NAMES.format(goneRecordings(gone).map(({ what }) => what))}`;
    return gone.length === 1
      ? { does, works: "it's back", them: "it", not: "it isn't" }
      : { does, works: "any of them are back", them: "them", not: "none are" };
  }
  const what = recordingsOf([
    ...gone.map(({ username, hasMore }) => ({ username, partly: hasMore })),
    ...breaking.map(({ username, of }) => ({ username, partly: of > 1 })),
  ]);
  // The page says what is wrong with each.
  if (gone.length > 0) {
    const works = "any of them work this time";
    return { does: `tries ${what}`, works, them: "those", not: "none do" };
  }
  const does = `tries to convert ${what}`;
  return breaking.length === 1
    ? { does, works: "it works", them: "it", not: "it doesn't" }
    : { does, works: "it works for any of them", them: "those", not: "it works for none" };
}
