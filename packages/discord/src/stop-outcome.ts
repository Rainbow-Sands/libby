import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  getSegmentAudioStatuses,
  getSessionProgress,
  noteUnsavedAudioTold,
  settleFailureNotice,
  settleNoSpeechNotice,
  waitsForMissingClips,
} from "@rainbot/db";

import { retryForADay } from "./post-retry.ts";
import { readRemovedClips } from "./removed-clips.ts";
import { readStopped, RECAP_ON_ITS_WAY, type StoppedRecap } from "./commands/dm-access.ts";

// What became of a session once its recording stopped, as far as the people at
// the table care.
// - recap: all its audio is saved and it is being written up.
// - recap-incomplete: the same, but some clips are not saved yet.
// - unsaved: no clip is saved yet. It is written up once they are.
// - failed: it failed for another reason.
// - silent: nobody was recorded, for certain.
// - strangers: only people from outside the session were, for certain, and
//   their clips are gone.
// - unplaced: somebody was recorded, but after a restart nothing tells whose the
//   clips are, so none is in the session.
// - set-aside: somebody was recorded, but no clip could be put in the session,
//   for another reason or one that isn't certain.
// - finished: it is done already, so the recap link says the rest.
// - unclosed: the database could not be told that it ended.
// - unknown: the answer could not be read.
export type StopOutcome =
  | "recap"
  | "recap-incomplete"
  | "unsaved"
  | "failed"
  | "silent"
  | "strangers"
  | "unplaced"
  | "set-aside"
  | "finished"
  | "unclosed"
  | "unknown";

export const SAVING_NOTE = "Libby is saving the audio.";

// Outcomes that still lead to a recap, which may wait for a subscription.
type RecapOutcome = "recap" | "recap-incomplete" | "unsaved";

function leadsToRecap(outcome: StopOutcome): outcome is RecapOutcome {
  return outcome === "recap" || outcome === "recap-incomplete" || outcome === "unsaved";
}

const NOTES: Record<Exclude<StopOutcome, RecapOutcome>, string | null> = {
  failed: "Libby couldn't transcribe this session and is looking into it.",
  silent: "Libby didn't hear anyone speak, so there won't be a recap.",
  // Nothing to say about people who weren't part of it.
  strangers: null,
  unplaced:
    "After a restart, Libby couldn't tell whose voices she had recorded. She won't use that audio, so there won't be a recap.",
  "set-aside": null,
  finished: null,
  unclosed: "Libby couldn't save the session yet and is looking into it.",
  unknown: null,
};

// What the recording notice and /stop's message say after "Recording stopped".
export function stopNote(
  outcome: StopOutcome,
  recap: StoppedRecap = RECAP_ON_ITS_WAY,
): string | null {
  if (outcome === "recap") return recap.recapNote;
  if (outcome === "recap-incomplete") return recap.incompleteNote;
  if (outcome === "unsaved") return recap.unsavedNote;
  return NOTES[outcome];
}

// The same once it is asked whether the recap waits for a subscription.
// noTranscript is only given when that was asked. Never rejects.
export async function readStopNote(
  outcome: StopOutcome,
  sessionId: string,
): Promise<{ note: string | null; noTranscript?: boolean }> {
  if (!leadsToRecap(outcome)) return { note: stopNote(outcome) };
  const recap = await readStopped(sessionId);
  return { note: stopNote(outcome, recap), noTranscript: recap.noTranscript };
}

// Why a clip whose speaker made no real sound was discarded.
export const EMPTY_CLIP_REASON = "Audio clip did not contain meaningful data";

// Why a clip of someone from outside the session was taken out of it.
export const STRANGERS_CLIP_REASON = "Recorded someone from outside the session";

// The same for one that may have been a stranger's.
export const DOUBTFUL_CLIP_REASON = "May have recorded someone from outside the session";

export interface ReadOutcomeOptions {
  // Whether this process saw the whole recording and lost none of it. What was
  // said without a clip, or in one that was set aside, leaves no trace in the
  // database, so without this nobody can say that no one spoke.
  heardAll?: boolean;
  // Whether it took out clips of people from outside the session.
  strangersHeard?: boolean;
  // Whether the bot restarted during the session.
  restarted?: boolean;
  // Whether clips were just taken out because they may be a stranger's.
  doubtful?: boolean;
}

// Until then the message says that the audio is being saved. A database that is
// only slow gets to answer: one that hangs fails by then (limitQueries).
const READ_TIMEOUT_MS = 30_000;

// Read once the session's shutdown is over. Never rejects.
export async function readStopOutcome(
  sessionId: string,
  sessionDir: string,
  options: ReadOutcomeOptions = {},
): Promise<StopOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(sessionId, sessionDir, options),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), READ_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.error(`[session] could not read what became of ${sessionId}:`, error);
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

async function read(
  sessionId: string,
  sessionDir: string,
  {
    heardAll = false,
    strangersHeard = false,
    restarted = false,
    doubtful = false,
  }: ReadOutcomeOptions,
): Promise<StopOutcome> {
  const [progress, segments, files, setAside] = await Promise.all([
    getSessionProgress(sessionId),
    getSegmentAudioStatuses(sessionId),
    clipFiles(sessionDir, "clips"),
    clipFiles(sessionDir, "unusable"),
  ]);
  if (!progress) return "unknown";
  if (progress.status === "recording" || progress.status === "closing") return "unclosed";

  const statuses = new Map(segments.map((segment) => [segment.segmentId, segment.audioStatus]));
  // A clip on disk that the database doesn't know is not saved either.
  // One of a stranger's that the disk won't delete is not the session's.
  const noted = readRemovedClips(sessionDir);
  const removed = Array.isArray(noted) ? noted : [];
  const onDisk = files.map(nameOf).some((segmentId) => {
    if (removed.includes(segmentId)) return false;
    const status = statuses.get(segmentId);
    return status !== "ready" && status !== "discarded";
  });
  // One that the transcript waits for, though its folder is missing now.
  const waited = segments.some(
    ({ segmentId, audioStatus }) => audioStatus === "recording" && !removed.includes(segmentId),
  );
  const unsaved = onDisk || waited;
  const heard = segments.some((segment) => segment.audioStatus !== "discarded");
  // Clips the database never heard of are saved later, but this session is
  // written up without them, so neither "no recap" nor "a recap" is certain.
  if (!heard) {
    const unplaced =
      doubtful ||
      segments.some(({ error }) => error === DOUBTFUL_CLIP_REASON) ||
      // Nothing beside the clip says whose it is.
      (restarted &&
        setAside.some((file, _i, all) => isClip(file) && !all.includes(nameOf(file) + ".json")));
    if ((unplaced || setAside.length > 0) && !unsaved && progress.status !== "failed") {
      return unplaced ? "unplaced" : "set-aside";
    }
    const silent = segments.every(
      ({ error }) =>
        error === EMPTY_CLIP_REASON || (strangersHeard && error === STRANGERS_CLIP_REASON),
    );
    if (unsaved || !heardAll || !silent) return "unknown";
    return strangersHeard ? "strangers" : "silent";
  }
  if (progress.status === "done") return "finished";
  if (progress.status === "failed") {
    return unsaved && (await waitsForMissingClips(sessionId)) ? "unsaved" : "failed";
  }
  if (!segments.some((segment) => segment.audioStatus === "ready")) {
    return unsaved ? "unsaved" : "unknown";
  }
  return unsaved ? "recap-incomplete" : "recap";
}

// The worker posts its own notice a minute after a run ends (NOTICE_DELAY_SECONDS
// in @rainbot/db), or once the database is back.
// So it is told quickly after a short failure, and a long one doesn't fill the log.
const SETTLE_RETRY_DELAYS_MS = [
  2_000,
  5_000,
  ...Array<number>(18).fill(10_000),
  ...Array<number>(10).fill(60_000),
  5 * 60_000,
];

// What each session's message says while the database isn't told yet.
const telling = new Map<string, StopOutcome>();

// Call once a message in the channel really says what became of the session:
// the worker's own notice would then only repeat it. Waits for one try; when
// the database fails, it goes on in the background, since nothing else would,
// until the message says something else. Never rejects.
export async function outcomeTold(sessionId: string, outcome: StopOutcome): Promise<void> {
  telling.set(sessionId, outcome);
  const wanted = () => telling.get(sessionId) === outcome;
  const settled = () => {
    if (wanted()) telling.delete(sessionId);
  };
  try {
    await settleNotices(sessionId, outcome);
    settled();
  } catch (error) {
    console.error(`[session] could not take back the notice of ${sessionId}:`, error);
    void retryForADay(
      `take back the notice of ${sessionId}`,
      () => settleNotices(sessionId, outcome),
      { wanted, delaysMs: SETTLE_RETRY_DELAYS_MS },
    ).then(settled);
  }
}

// Safe to repeat: it only changes a notice that is still to be posted.
async function settleNotices(sessionId: string, outcome: StopOutcome): Promise<void> {
  // The worker would say that it found no speech, which isn't so in the others.
  if (["silent", "strangers", "unplaced", "set-aside"].includes(outcome))
    await settleNoSpeechNotice(sessionId);
  if (outcome === "failed") await settleFailureNotice(sessionId, "told");
  if (outcome === "unsaved") await settleFailureNotice(sessionId, "waiting");
  if (outcome === "unsaved" || outcome === "recap-incomplete") {
    await noteUnsavedAudioTold(sessionId);
  }
}

const nameOf = (file: string) => path.parse(file).name;
const isClip = (file: string) => path.extname(file) === ".ogg";

async function clipFiles(sessionDir: string, folder: "clips" | "unusable"): Promise<string[]> {
  try {
    return await readdir(path.join(sessionDir, folder));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
