import type { KeptResults, SessionStatus, SilentRecordings } from "@rainbot/db";
import { isolateName } from "$lib/isolate-name";
import { NAMES, NUMBERS } from "$lib/transcript-gaps";

// The files of a per-player upload in which Libby couldn't hear anyone, and which
// therefore gave the transcript nothing: whose they are, and what to do about it. The
// file may really be without speech, so nothing here says that words were lost. Show these
// texts with WithNames.svelte, since a name may be written from right to left.

const fileCount = ({ players }: SilentRecordings) =>
  players.reduce((sum, { silent }) => sum + silent, 0);

// Whether it is all of them: in the others she heard nobody either.
const isAll = (silent: SilentRecordings) => silent.nobody || fileCount(silent) === silent.total;

// "Morgan's", "Pip's", "another player's": without a name the player can't be told from the
// others. Players without a name whose files are all silent are counted.
function possessives(players: SilentRecordings["players"], others: boolean): string[] {
  const named = players.flatMap(({ username }) =>
    username === null ? [] : [`${isolateName(username)}'s`],
  );
  const nameless = players.length - named.length;
  if (nameless === 0) return named;
  const other = others || named.length > 0;
  if (nameless === 1) return [...named, other ? "another player's" : "a player's"];
  return [
    ...named,
    `${NUMBERS[nameless - 2] ?? nameless} ${other ? "other players'" : "players'"}`,
  ];
}

// "Morgan's recording", "Morgan's and Pip's recordings", "two of Morgan's recordings",
// "Morgan's recording and one of Pip's".
function whoseRecordings({ players }: SilentRecordings): string {
  const whole = players.filter(({ silent, of }) => silent === of);
  const partly = players
    .filter(({ silent, of }) => silent < of)
    .toSorted((a, b) => Number(a.username === null) - Number(b.username === null));
  const files = whole.reduce((sum, { silent }) => sum + silent, 0);
  const wholes =
    whole.length > 0
      ? `${NAMES.format(possessives(whole, false))} ${files === 1 ? "recording" : "recordings"}`
      : null;
  return NAMES.format([
    ...(wholes ? [wholes] : []),
    ...partly.map((player, index) => {
      const number = player.silent === 1 ? "one" : (NUMBERS[player.silent - 2] ?? player.silent);
      const noun = !wholes && index === 0 ? " recordings" : "";
      return `${number} of ${possessives([player], whole.length + index > 0)[0]}${noun}`;
    }),
  ]);
}

function where(silent: SilentRecordings): string {
  if (!isAll(silent)) return whoseRecordings(silent);
  return silent.total === 1 ? "the recording" : "any of the recordings";
}

// The line under a session in the campaign's list.
export function silentRecordingsSummary(silent: SilentRecordings): string {
  return `Libby couldn't hear anyone in ${where(silent)}.`;
}

// The session page's note, for everyone who can open it. Null for a session that failed
// without a transcript, whose panel says why.
export function silentRecordingsNote(
  silent: SilentRecordings,
  { status, kept }: { status: SessionStatus; kept: KeptResults },
): string | null {
  if (status === "failed" && !kept.hasTranscript) return null;
  const working = status !== "done" && status !== "failed";
  const all = isAll(silent);
  const [it, may] =
    (all ? silent.total : fileCount(silent)) === 1
      ? ["it", "There may be no speech in it, or it may be too quiet for her."]
      : ["them", "There may be no speech in them, or they may be too quiet for her."];
  // There is no transcript, for another reason that the page gives.
  if (!working && !kept.hasTranscript && !all) {
    return `${silentRecordingsSummary(silent)} ${may}`;
  }
  const results = working || kept.hasRecap ? "the transcript or recap" : "the transcript";
  const effect = all
    ? `there ${working ? "will be" : "is"} no transcript or recap`
    : `nothing from ${it} ${working ? "will be" : "is"} in ${results}`;
  return `Libby couldn't hear anyone in ${where(silent)}, so ${effect}. ${may}`;
}

// What to do about it, only for someone who may upload to the campaign and can delete the
// session now: the app can't replace a file, and a second session would tell the evening
// twice. `onTrial`: the new upload takes one of the DM's free trial sessions, another
// only if this session has one now.
export function silentRecordingsAdvice(
  silent: SilentRecordings,
  { onTrial }: { onTrial: boolean },
): string {
  const slot = silent.tookTrialSlot ? "another" : "a";
  const use = onTrial ? `, which uses ${slot} free trial session.` : ".";
  if (silent.total === 1) {
    return `Play the file to check. If someone does speak in it, make it louder, then delete this session and upload the file again. Libby will transcribe it again${use}`;
  }
  return `${check(silent)} Then, once you have all of this session's recordings at hand, delete this session and upload them all again. Libby will transcribe everything again${use}`;
}

function check(silent: SilentRecordings): string {
  const { players } = silent;
  const all = isAll(silent);
  // The names of the files aren't kept, so nothing tells which of a player's it was.
  if (!all && players.some(({ silent: files, of }) => files < of)) {
    const play = players.some(({ username }) => username === null)
      ? "Play the recordings to check."
      : `Play ${NAMES.format(possessives(players, false))} recordings to check.`;
    return fileCount(silent) === 1
      ? `${play} If one is very quiet but someone does speak in it, make it louder.`
      : `${play} If any are very quiet but someone does speak in them, make those louder.`;
  }
  return !all && fileCount(silent) === 1
    ? "Play the file to check. If someone does speak in it, make it louder."
    : "Play the files to check. If someone does speak in them, make them louder.";
}
