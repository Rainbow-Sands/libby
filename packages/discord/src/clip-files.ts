import path from "node:path";
import {
  getAudioSegmentsForRecovery,
  getSegmentAudioStatuses,
  type ClipStart,
  isDataError,
  EMPTY_CLIP_MESSAGE,
  LOST_CLIP_MESSAGE,
  markSegmentAudioFailed,
} from "@rainbot/db";
import {
  completeAudioSegment,
  type ClipRetryOptions,
  discardAudioSegment,
  registerLateAudioSegments,
  removeAudioSegments,
  type SegmentRef,
} from "@rainbot/worker";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ask,
  mkdir,
  readFile,
  isSilent,
  readdir,
  rename,
  renameSync,
  rm,
  rmdir,
  statSync,
  untilAnswering,
  writeFileSync,
} from "./disk.ts";
import {
  forgetFolderMadeAgain,
  isClipFolderMissing,
  isRecordingsDiskMissing,
} from "./clip-folder.ts";
import {
  forgetRemovedClips,
  isSetAsideOf,
  readRemovedClips,
  readSessionPeople,
} from "./removed-clips.ts";
import { removeRestartNote } from "./restart-note.ts";
import { forgetStrangerClips } from "./stranger-clips.ts";
import { forgetWaiting } from "./waiting-note.ts";
import { DOUBTFUL_CLIP_REASON, STRANGERS_CLIP_REASON } from "./stop-outcome.ts";
import { createSaveLimit, unlessAborted, type SaveLimit } from "./save-limit.ts";

// An Ogg Opus file with only its mandatory header pages (OpusHead/OpusTags)
// and no real audio is well under this. A stream error that fires almost
// immediately after an activation starts can leave ffmpeg with ~0 bytes of
// PCM before its stdin is closed — it still exits 0 and writes a header-only
// file, which the transcription server then fails to do anything with.
const MIN_CLIP_BYTES = 1024;

// Unreadable: the disk failed to say, or is missing with the clip's folder,
// which may pass. Such a clip may be the
// only copy of its audio, so it is never counted as empty or missing: its file
// and its segment stay as they are until someone looks again.
export type ClipAudio = "usable" | "empty" | "missing" | "unreadable";

export function checkClipAudio(filePath: string, recordedAt = new Date()): ClipAudio {
  try {
    return statSync(filePath).size >= MIN_CLIP_BYTES ? "usable" : "empty";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return missingClip(filePath, recordedAt);
    console.error(`[session] could not read clip ${filePath}, leaving it for later:`, error);
    return "unreadable";
  }
}

// Not missing by itself while its folder is.
function missingClip(filePath: string, recordedAt: Date): ClipAudio {
  try {
    return isClipFolderMissing(path.dirname(path.dirname(filePath)), recordedAt)
      ? "unreadable"
      : "missing";
  } catch (error) {
    console.error(`[session] could not look for clip ${filePath}, leaving it for later:`, error);
    return "unreadable";
  }
}

// Beside each clip that Postgres doesn't know about yet lies a sidecar, a
// small JSON file saying whose clip it is and when it was said. A clip that
// starts while the database is down can then still be registered when the
// session stops or the bot restarts.
interface ClipSidecar extends SegmentRef {
  runId: string;
}

const SIDECAR_EXTENSION = ".json";

export function sidecarPath(clipPath: string): string {
  const { dir, name } = path.parse(clipPath);
  return path.join(dir, name + SIDECAR_EXTENSION);
}

const TEMPORARY_EXTENSION = ".tmp";

// The sidecars that the disk hasn't taken, by their place there. They count like the ones it
// has, and are written as soon as it takes them: without one, nobody could tell whose
// the clip is.
const unwritten = new Map<string, ClipSidecar>();
const WRITE_AGAIN_MS = 10_000;

// Synchronous, so the sidecar is there before the clip is. A failure is only logged: the
// clip is recorded either way, and usually registered at once.
export function writeSidecar(clipPath: string, runId: string, ref: SegmentRef): void {
  const target = sidecarPath(clipPath);
  const waits = unwritten.has(target);
  unwritten.set(target, { ...ref, runId });
  try {
    writeWaiting(target);
  } catch (error) {
    console.error(`[session] could not write the sidecar of segment ${ref.segmentId} yet:`, error);
    if (!waits) void keepWriting(target);
  }
}

// Beside the old one before replacing it, so a crash leaves one of them whole.
function writeWaiting(target: string): void {
  const sidecar = unwritten.get(target);
  if (!sidecar) return;
  writeFileSync(target + TEMPORARY_EXTENSION, JSON.stringify(sidecar));
  renameSync(target + TEMPORARY_EXTENSION, target);
  unwritten.delete(target);
}

// Until it is written, or not needed any more (removeFile).
async function keepWriting(target: string): Promise<void> {
  while (unwritten.has(target)) {
    if (isSilent(target)) await untilAnswering(target);
    else await sleep(WRITE_AGAIN_MS, undefined, { ref: false });
    try {
      writeWaiting(target);
    } catch {
      // Said already.
    }
  }
}

// Once Postgres knows the clip. Never rejects.
export async function removeSidecar(clipPath: string): Promise<void> {
  await removeFile(sidecarPath(clipPath));
}

// For a session that was deleted.
export function forgetUnwrittenSidecars(sessionDir: string): void {
  for (const target of unwritten.keys()) {
    if (path.dirname(path.dirname(target)) === sessionDir) unwritten.delete(target);
  }
}

// Uploads and saves a clip (completeAudioSegment), touching its file only through disk.ts.
export const saveClip = (
  sessionId: string,
  runId: string,
  clipPath: string,
  ref: SegmentRef,
  options: Omit<ClipRetryOptions, "onDisk"> = {},
) => completeAudioSegment(sessionId, runId, clipPath, ref, { ...options, onDisk: ask });

function parseSidecar(segmentId: string, json: string): ClipSidecar {
  const value = JSON.parse(json) as Partial<ClipSidecar>;
  const { runId, audioFile, timestamp, userId, username, endedAt } = value;
  if (
    value.segmentId !== segmentId ||
    typeof runId !== "string" ||
    typeof audioFile !== "string" ||
    typeof userId !== "string" ||
    typeof timestamp !== "string" ||
    Number.isNaN(Date.parse(timestamp))
  ) {
    throw new Error("not a clip's sidecar");
  }
  return { segmentId, runId, audioFile, timestamp, userId, username, endedAt };
}

// Rejects when the disk fails to say: no clips would be a wrong answer.
async function listClips(sessionDir: string): Promise<string[]> {
  const clipsDir = path.join(sessionDir, "clips");
  try {
    const files = new Set(await readdir(clipsDir));
    for (const target of unwritten.keys()) {
      if (path.dirname(target) === clipsDir) files.add(path.basename(target));
    }
    return [...files];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

// Damaged: it says nothing useful, or the bot may not read it, and never will.
// Unreadable: the disk failed to give it now, which may pass.
type SidecarProblem = "missing" | "damaged" | "unreadable";

async function readSidecar(
  sessionDir: string,
  segmentId: string,
): Promise<ClipSidecar | SidecarProblem> {
  const file = sidecarPath(path.join(sessionDir, "clips", `${segmentId}.ogg`));
  const newest = unwritten.get(file);
  if (newest) return newest;
  try {
    return parseSidecar(segmentId, await readFile(file, "utf8"));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return "missing";
    console.error(`[session] could not read the sidecar of segment ${segmentId}:`, error);
    return code && code !== "EACCES" && code !== "EPERM" ? "unreadable" : "damaged";
  }
}

// A file that can't be deleted or moved is only logged, and tried again
// whenever the session's clips are: nothing in the database waits for it.
async function removeFile(file: string): Promise<boolean> {
  unwritten.delete(file);
  try {
    await rm(file, { force: true });
    return true;
  } catch (error) {
    console.error(`[session] could not delete ${file}:`, error);
    return false;
  }
}

const unusableDir = (sessionDir: string) => path.join(sessionDir, "unusable");

// Moves a clip that can never be registered, since nothing says whose it is or
// the database has no place for it, out of the clips to save. Its audio is
// kept for someone to look at, without holding anything up, with whatever
// there is of its sidecar.
// Returns whether it was moved.
async function setAside(sessionDir: string, segmentId: string, reason: string): Promise<boolean> {
  const unusable = unusableDir(sessionDir);
  const clip = path.join(sessionDir, "clips", `${segmentId}.ogg`);
  const sidecar = sidecarPath(clip);
  try {
    await mkdir(unusable, { recursive: true });
    writeWaiting(sidecar);
    for (const file of [clip, sidecar, sidecar + TEMPORARY_EXTENSION]) {
      await rename(file, path.join(unusable, path.basename(file))).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        },
      );
    }
    console.error(`[session] moved clip ${segmentId} to ${unusable}: ${reason}`);
    return true;
  } catch (error) {
    console.error(`[session] could not move clip ${segmentId} (${reason}):`, error);
    return false;
  }
}

// Registers the clips that have a sidecar, so they can be saved like any
// other. A clip refused for good (its session was deleted, or an admin stopped it
// before the clip began) is deleted, as is one with no usable audio. One the disk
// can't read now is left for the next time. Rejects when a clip couldn't be
// registered but may be later, or the disk can't list them: the session must
// not close without them. Two callers may do this at once: registering a clip
// twice changes nothing.
async function registerUnregisteredClips(
  sessionId: string,
  runId: string | null,
  sessionDir: string,
  busy: (segmentId: string) => boolean,
): Promise<void> {
  const byRun = new Map<string, ClipSidecar[]>();
  for (const file of await listClips(sessionDir)) {
    const { name: segmentId, ext } = path.parse(file);
    if (ext !== SIDECAR_EXTENSION) continue;
    // Also one that began since: its file is still too short, and would be
    // taken for a clip without audio.
    if (busy(segmentId)) continue;
    // One clip's bad sidecar must not keep the others out. removeSavedClips
    // deals with it.
    const sidecar = await readSidecar(sessionDir, segmentId);
    if (typeof sidecar === "string" || (runId !== null && sidecar.runId !== runId)) continue;
    // A clip that has a row after all keeps it: with no usable audio,
    // saveUnsavedClips deals with the row.
    const audio = checkClipAudio(path.join(sessionDir, "clips", `${segmentId}.ogg`));
    if (audio === "unreadable") continue;
    if (audio !== "usable") {
      await removeClip(sessionDir, segmentId);
      continue;
    }
    byRun.set(sidecar.runId, [...(byRun.get(sidecar.runId) ?? []), sidecar]);
  }

  for (const [sidecarRunId, sidecars] of byRun) {
    try {
      await registerBatch(sessionId, sidecarRunId, sessionDir, sidecars);
    } catch (error) {
      if (!isDataError(error)) throw error;
      // One bad clip must not keep the others out.
      for (const sidecar of sidecars) {
        try {
          await registerBatch(sessionId, sidecarRunId, sessionDir, [sidecar]);
        } catch (clipError) {
          if (!isDataError(clipError)) throw clipError;
          console.error(`[session] Postgres rejects clip ${sidecar.segmentId}:`, clipError);
          await setAside(sessionDir, sidecar.segmentId, "Postgres rejects its details");
        }
      }
    }
  }
}

async function registerBatch(
  sessionId: string,
  runId: string,
  sessionDir: string,
  sidecars: readonly ClipSidecar[],
): Promise<void> {
  const answer = await registerLateAudioSegments(sessionId, runId, sidecars);
  const refused = new Set(answer.refused);
  const unusable = new Set(answer.unusable);
  for (const { segmentId } of sidecars) {
    if (refused.has(segmentId)) {
      await removeClip(sessionDir, segmentId);
    } else if (unusable.has(segmentId)) {
      await setAside(sessionDir, segmentId, "its session never had its run");
    } else {
      await removeFile(sidecarPath(path.join(sessionDir, "clips", `${segmentId}.ogg`)));
    }
  }
  const kept = sidecars.length - refused.size - unusable.size;
  if (kept) console.log(`[session] registered ${kept} late clip(s) of ${sessionId}`);
  if (refused.size) {
    console.warn(
      `[session] deleted ${refused.size} clip(s) of ${sessionId}: it was deleted, or an admin stopped it before they began`,
    );
  }
}

export interface SidecarSpeakers {
  userIds: Set<string>;
  lastClipAt: Date | null;
  // False when a sidecar or their folder can't be read, or the folder is
  // missing, so someone may be missing.
  complete: boolean;
}

// Everyone who has a clip that isn't in Postgres yet, and isn't one of `own`.
export async function listSidecarSpeakers(
  sessionDir: string,
  own: ReadonlySet<string> = new Set(),
  strangers: { has: (segmentId: string) => boolean } = new Set(),
): Promise<SidecarSpeakers> {
  const userIds = new Set<string>();
  let last = 0;
  let complete = !lacksEarlierClips(sessionDir);
  const files = await listClips(sessionDir).catch((error: unknown) => {
    console.error(`[session] could not list the clips in ${sessionDir}:`, error);
    complete = false;
    return [];
  });
  for (const file of files) {
    const { name: segmentId, ext } = path.parse(file);
    if (ext !== SIDECAR_EXTENSION || own.has(segmentId)) continue;
    const sidecar = await readSidecar(sessionDir, segmentId);
    if (typeof sidecar !== "string") {
      if (!strangers.has(segmentId)) userIds.add(sidecar.userId);
      // The end can be before the start when the clock was set back.
      last = Math.max(last, Date.parse(sidecar.timestamp), Date.parse(sidecar.endedAt ?? "") || 0);
    } else if (sidecar !== "missing") complete = false;
  }
  return { userIds, lastClipAt: last ? new Date(last) : null, complete };
}

// When every clip that isn't in Postgres yet began. Null when one doesn't say.
export async function listSidecarStarts(sessionDir: string): Promise<ClipStart[] | null> {
  const starts: ClipStart[] = [];
  for (const file of await listClips(sessionDir)) {
    const { name: segmentId, ext } = path.parse(file);
    if (ext !== SIDECAR_EXTENSION) continue;
    const sidecar = await readSidecar(sessionDir, segmentId);
    if (sidecar === "missing") continue;
    if (typeof sidecar === "string") return null;
    starts.push({ segmentId, userId: sidecar.userId, recordedAt: sidecar.timestamp });
  }
  return starts;
}

function lacksEarlierClips(sessionDir: string): boolean {
  try {
    return isClipFolderMissing(sessionDir);
  } catch {
    return true;
  }
}

// The audio goes first: a clip without a sidecar is one nobody may delete.
// Returns whether both are gone.
export async function removeClip(sessionDir: string, segmentId: string): Promise<boolean> {
  const clip = path.join(sessionDir, "clips", `${segmentId}.ogg`);
  return (await removeFile(clip)) && (await removeFile(sidecarPath(clip)));
}

// Deletes what was set aside of a clip. Returns whether all of it is gone.
async function removeSetAside(sessionDir: string, segmentId: string): Promise<boolean> {
  const unusable = unusableDir(sessionDir);
  let files: string[];
  try {
    files = await readdir(unusable);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    console.error(`[session] could not look for clip ${segmentId} in ${unusable}:`, error);
    return false;
  }
  const own = files.filter((file) => isSetAsideOf(file, segmentId));
  if (own.length === 0) return true;
  const gone = await Promise.all(own.map((file) => removeFile(path.join(unusable, file))));
  // Only when nothing else is in it. An empty one would keep the session's
  // directory for ever.
  await rmdir(unusable).catch(() => undefined);
  return gone.every(Boolean);
}

// Removes clips of people who weren't in the session from disk, with the
// sidecars that would register them and anything set aside of them, and from
// Postgres and storage. Returns whether the disk let go of all of them. Safe to
// repeat.
export async function removeStrangersClips(
  sessionId: string,
  sessionDir: string,
  segmentIds: readonly string[],
): Promise<boolean> {
  const gone = await Promise.all(
    segmentIds.flatMap((id) => [removeClip(sessionDir, id), removeSetAside(sessionDir, id)]),
  );
  await removeAudioSegments(sessionId, segmentIds, STRANGERS_CLIP_REASON);
  return gone.every(Boolean);
}

// The directories of the sessions whose strangers' clips the disk wouldn't let go
// of, the last time that was tried (undeleted-clips.ts).
export const refusedRemovals = new Set<string>();

// Finishes a removal that a crash or the disk cut short (noteRemovedClips).
// A file the disk still won't delete keeps the note, so that nothing registers
// it, and is tried again later. Returns whether clips were taken out only because
// they may be a stranger's.
export async function finishRemovingClips(sessionId: string, sessionDir: string): Promise<boolean> {
  const segmentIds = readRemovedClips(sessionDir);
  if (!segmentIds) return false;
  if (segmentIds === "damaged") return setDoubtfulClipsAside(sessionId, sessionDir);
  if (await removeStrangersClips(sessionId, sessionDir, segmentIds)) {
    refusedRemovals.delete(sessionDir);
    forgetRemovedClips(sessionDir);
  } else refusedRemovals.add(sessionDir);
  return false;
}

// When the list of the clips to remove is damaged: all that may have been on it,
// which is every clip of someone not known to have been in the session. Without
// a list of those people either, that is every clip not stored yet. Stored ones
// are then left alone, as they may be the whole session. Rejects when the disk
// or the database fails to say whose a clip is, which may pass.
async function listDoubtfulClips(sessionId: string, sessionDir: string): Promise<DoubtfulClip[]> {
  const known = readSessionPeople(sessionDir);
  const people = new Set(known);
  // The files first: one registered meanwhile is then in the database.
  const onDisk = new Set((await listClips(sessionDir)).map(segmentOf));
  const segments = new Map(
    (await getAudioSegmentsForRecovery(sessionId)).map((segment) => [segment.segmentId, segment]),
  );
  const doubtful: DoubtfulClip[] = [];
  for (const segmentId of new Set([...onDisk, ...segments.keys()])) {
    const segment = segments.get(segmentId);
    const stored = segment?.audioStatus === "ready";
    if (stored && !known) continue;
    let userId = segment?.userId;
    if (!segment) {
      const sidecar = await readSidecar(sessionDir, segmentId);
      if (sidecar === "unreadable") throw new Error(`can't tell yet whose clip ${segmentId} is`);
      if (typeof sidecar !== "string") userId = sidecar.userId;
    }
    if (userId && people.has(userId)) continue;
    doubtful.push({ segmentId, onDisk: onDisk.has(segmentId), stored });
  }
  return doubtful;
}

interface DoubtfulClip {
  segmentId: string;
  onDisk: boolean;
  stored: boolean;
}

// Takes them out of the session. Those on disk are kept in unusable/, as they
// may be the only copy of what someone from the session said. One that can't be
// moved there stays as it is, since a discarded clip's file is deleted, and the
// list stays too, so that nothing saves it and it is tried again. Returns whether
// there were any to take out.
async function setDoubtfulClipsAside(sessionId: string, sessionDir: string): Promise<boolean> {
  const doubtful = await listDoubtfulClips(sessionId, sessionDir);
  const left: DoubtfulClip[] = [];
  const out: string[] = [];
  let kept = 0;
  for (const clip of doubtful) {
    if (!clip.onDisk) out.push(clip.segmentId);
    else if (await setAside(sessionDir, clip.segmentId, "it may be a stranger's")) {
      out.push(clip.segmentId);
      kept++;
    } else left.push(clip);
  }
  console.error(
    `[session] the list of strangers' clips of ${sessionId} is damaged: left out ${out.length} clip(s) that may be theirs, ${kept} of them kept in ${path.join(sessionDir, "unusable")}; ${left.length} could not be moved yet`,
  );
  await removeAudioSegments(sessionId, out, DOUBTFUL_CLIP_REASON);
  // It would be in the transcript if the session closed now.
  if (left.some((clip) => clip.stored)) {
    throw new Error(`could not move stored clips of ${sessionId} that may be a stranger's`);
  }
  if (!left.length) forgetRemovedClips(sessionDir);
  return out.length > 0;
}

export interface SaveClipsOptions {
  // Clips to leave alone, besides busyClips. Looked at again for each clip, so
  // clips may be added while this runs: a session that records adds each one
  // before registering it.
  skip?: ReadonlySet<string>;
  // To save no others.
  only?: ReadonlySet<string>;
  // How long to wait for the uploads, by default a limit of its own. After
  // that they carry on in the background, every clip still getting its try:
  // one left `recording` with nobody uploading it would hold the transcript
  // until the next restart.
  limit?: SaveLimit;
  // The pass over closed sessions' clips this call is part of.
  pass?: RetryPass;
}

// A pass that tries many clips once each and comes back later for the rest.
// It is over once several tries in a row failed (storage or the database is
// down, and every further try would fail too), or when the bot shuts down.
export class RetryPass {
  static readonly FAILURES_IN_A_ROW = 5;
  #failures = 0;
  readonly #stop: AbortSignal | undefined;

  constructor(stop?: AbortSignal) {
    this.#stop = stop;
  }

  get over(): boolean {
    return this.#failures >= RetryPass.FAILURES_IN_A_ROW || this.#stop?.aborted === true;
  }

  succeeded(): void {
    if (!this.over) this.#failures = 0;
  }

  failed(): void {
    this.#failures++;
  }

  // Storage hangs: waiting for it again at every session would take hours.
  giveUp(): void {
    this.#failures = RetryPass.FAILURES_IN_A_ROW;
  }
}

// In a new order each time, so a few clips that can never be saved don't end
// every pass before the others had their turn.
export function shuffled<T>(items: readonly T[]): T[] {
  return items
    .map((item) => ({ item, order: Math.random() }))
    .toSorted((a, b) => a.order - b.order)
    .map(({ item }) => item);
}

const UPLOADS_AT_ONCE = 4;

// Clips (by segment id) this process is recording, encoding or uploading, in
// any session, including uploads nobody waits for any more. Callers of
// saveUnsavedClips pass it as skip, so none is read half-written. The clips
// saveUnsavedClips uploads or is about to join it, so a second call never
// uploads the same clip.
export const busyClips = new Set<string>();

// Uploads still going, by session.
const uploadsGoing = new Map<string, Set<Promise<unknown>>>();

export function trackUpload(sessionId: string, upload: Promise<unknown>): void {
  const going = uploadsGoing.get(sessionId) ?? new Set();
  uploadsGoing.set(sessionId, going.add(upload));
  const ended = () => {
    going.delete(upload);
    if (going.size === 0 && uploadsGoing.get(sessionId) === going) uploadsGoing.delete(sessionId);
  };
  upload.then(ended, ended);
}

// Settles once the session's uploads going now have ended, well or not. Null
// when there are none. Never rejects.
export function uploadsLeft(sessionId: string): Promise<void> | null {
  const going = uploadsGoing.get(sessionId);
  return going ? Promise.allSettled(going).then(() => undefined) : null;
}

// Saves every clip of the run that is not stored yet: one interrupted by a
// crash, one whose upload failed, or one left `recording` because the database
// was unreachable when it finished. A clip whose file is too short to hold audio
// is discarded, unless its upload already failed: then it is lost, and stays a gap.
// So is one whose file is gone, also after a failed upload, but it is left as it is
// while the disk it was recorded on is missing. Nothing waits for a lost clip
// (LOST_CLIP_MESSAGE, or EMPTY_CLIP_MESSAGE when its file held nothing). Should the file turn up, it is still saved. runId null saves every run's clips, for a session that has closed
// (markSegmentReady still saves a late clip, or refuses it for good and the
// upload and file are deleted); it discards no clip, but one with no usable audio
// becomes a gap, since a clip left `recording` would hold up a later run forever,
// and files too short to hold audio are deleted. A clip the disk can't read now is left as it is, to
// be tried again by the next call. Clips the database never heard of are
// registered first (registerUnregisteredClips). Rejects when the database
// can't be reached; a clip that only storage refuses keeps its file for the
// next try. Returns the number of the session's clips.
export async function saveUnsavedClips(
  sessionId: string,
  runId: string | null,
  sessionDir: string,
  { skip, only, limit, pass }: SaveClipsOptions = {},
): Promise<number> {
  // Taken before the database is read: a clip whose upload finishes meanwhile
  // would still be listed as `recording` with its file gone, and be discarded.
  // Clips on their way out must not come back.
  const noted = readRemovedClips(sessionDir);
  const removed =
    noted === "damaged"
      ? (await listDoubtfulClips(sessionId, sessionDir)).map(({ segmentId }) => segmentId)
      : (noted ?? []);
  const busyBefore = new Set([...(skip ?? []), ...busyClips, ...removed]);
  const busy = (id: string) =>
    busyBefore.has(id) ||
    busyClips.has(id) ||
    skip?.has(id) === true ||
    (only !== undefined && !only.has(id));
  await registerUnregisteredClips(sessionId, runId, sessionDir, busy);
  const segments = await getAudioSegmentsForRecovery(sessionId);
  type QueuedClip = { segment: (typeof segments)[number]; runId: string; audioFile: string };
  let queue: QueuedClip[] = [];
  // Clips without audio first: the session must not close before they are
  // settled, and that needs no storage.
  for (const segment of segments) {
    const segmentRunId = segment.runId;
    if (segmentRunId === null || (runId !== null && segmentRunId !== runId)) continue;
    if (segment.audioStatus === "ready") continue;
    if (busy(segment.segmentId)) continue;

    const extension = path.extname(segment.audioObjectKey) || ".ogg";
    const audioFile = `clips/${segment.segmentId}${extension}`;
    const audioPath = path.join(sessionDir, audioFile);
    const audio = checkClipAudio(audioPath, new Date(segment.timestamp));
    if (audio === "unreadable") continue;
    if (audio === "usable") {
      busyClips.add(segment.segmentId);
      queue.push({ segment, runId: segmentRunId, audioFile });
      continue;
    }
    try {
      // The folder may be one that was left where the disk belongs.
      if (audio === "missing" && isRecordingsDiskMissing(sessionDir, segment.recordingsDisk)) {
        continue;
      }
      const message = audio === "missing" ? LOST_CLIP_MESSAGE : EMPTY_CLIP_MESSAGE;
      // A file that held nothing was deleted, so later it is missing.
      const known =
        segment.audioStatus === "failed" &&
        (segment.error === message || segment.error === EMPTY_CLIP_MESSAGE);
      const discard = segment.audioStatus === "recording" && audio !== "missing" && runId !== null;
      if (!known && !discard) {
        await markSegmentAudioFailed(sessionId, segmentRunId, segment.segmentId, message);
      }
      if (discard) {
        await discardAudioSegment(
          sessionId,
          segmentRunId,
          segment.segmentId,
          "Recording was interrupted before a usable clip was written",
        );
      } else if (runId === null) {
        // Too short to hold audio, it would only keep the directory forever.
        await rm(audioPath, { force: true });
      }
    } catch (error) {
      console.error(`[session] could not settle segment ${segment.segmentId}:`, error);
    }
  }

  // completeAudioSegment has its own retries, so once one clip still fails,
  // storage is down: the clips after it get a single attempt each, and keep
  // their files for the next try.
  let storageDown = pass !== undefined;
  if (pass) {
    // First the clips still `recording`: they hold up their session's transcript.
    const { recording = [], rest = [] } = Object.groupBy(shuffled(queue), ({ segment }) =>
      segment.audioStatus === "recording" ? "recording" : "rest",
    );
    queue = [...recording, ...rest];
  }
  const waiting = limit ?? createSaveLimit();
  const uploadQueued = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { segment, runId: segmentRunId, audioFile } = next;
      if (pass?.over) {
        busyClips.delete(segment.segmentId);
        continue;
      }
      try {
        await saveClip(
          sessionId,
          segmentRunId,
          path.join(sessionDir, audioFile),
          { ...segment, audioFile },
          {
            ...(storageDown ? { retryDelaysMs: [] } : {}),
            ...(segment.audioStatus === "failed" ? { alreadyFailed: true } : {}),
          },
        );
        waiting.saved();
        pass?.succeeded();
      } catch (error) {
        // Keep going: a clip that still can't be saved keeps its local file.
        storageDown = true;
        pass?.failed();
        console.error(`[session] could not save segment ${segment.segmentId}:`, error);
      } finally {
        busyClips.delete(segment.segmentId);
      }
    }
  };
  const uploads = Array.from({ length: Math.min(UPLOADS_AT_ONCE, queue.length) }, uploadQueued);
  for (const upload of uploads) trackUpload(sessionId, upload);
  await unlessAborted(Promise.all(uploads), waiting.signal);
  if (waiting.signal.aborted) pass?.giveUp();
  if (!limit) waiting.stop();
  return segments.length;
}

// Also of "id.json.tmp", a sidecar whose writing a crash cut off.
function segmentOf(file: string): string {
  return file.split(".", 1)[0]!;
}

// Deletes the local clips whose audio is stored or was discarded, and the
// session directory once nothing else is left in it. Everything else stays: a
// clip whose segment is still `recording` or `failed` is the only copy of its
// audio, and one with a sidecar is still to be registered. A clip with neither
// a segment nor a readable sidecar is set aside. Never rejects.
export async function removeSavedClips(sessionId: string, sessionDir: string): Promise<void> {
  const clipsDir = path.join(sessionDir, "clips");
  // Before the statuses: a clip registered meanwhile loses its sidecar, and
  // then has a status.
  let files: string[];
  const unregistered = new Set<string>();
  let statuses: Map<string, string>;
  try {
    files = await listClips(sessionDir);
    for (const file of files) {
      if (path.extname(file) !== SIDECAR_EXTENSION) continue;
      const segmentId = segmentOf(file);
      const sidecar = await readSidecar(sessionDir, segmentId);
      // It may be readable next time.
      if (typeof sidecar !== "string" || sidecar === "unreadable") unregistered.add(segmentId);
    }
    const segments = await getSegmentAudioStatuses(sessionId);
    statuses = new Map(segments.map((segment) => [segment.segmentId, segment.audioStatus]));
  } catch (error) {
    console.error(`[session] could not check clips of ${sessionId}, keeping them:`, error);
    return;
  }

  const kept = new Set<string>();
  const unknown = new Set<string>();
  for (const file of files) {
    const segmentId = segmentOf(file);
    const ext = path.extname(file);
    const status = statuses.get(segmentId);
    const known = status !== undefined || unregistered.has(segmentId);
    const confirmed = status === "ready" || status === "discarded";
    // A sidecar has done its work once its clip has a segment, and a cut-off
    // one is no use beside a whole one.
    const spent = ext === SIDECAR_EXTENSION ? status !== undefined : ext === TEMPORARY_EXTENSION;
    if (!known) {
      unknown.add(segmentId);
    } else if (!(confirmed || spent) || !(await removeFile(path.join(clipsDir, file)))) {
      kept.add(segmentId);
    }
  }
  for (const segmentId of unknown) {
    await setAside(sessionDir, segmentId, "nothing says whose it is");
  }

  if (kept.size > 0) {
    console.error(`[session] keeping ${kept.size} unsaved clip(s) in ${clipsDir}`);
    return;
  }
  // Without the folder, nobody could tell a clip that has no file from one
  // whose disk is missing. saveUnsavedClips settles it first.
  if ([...statuses.values()].includes("recording")) return;
  removeRestartNote(sessionDir);
  forgetWaiting(sessionDir);
  forgetStrangerClips(sessionDir);
  try {
    forgetFolderMadeAgain(sessionDir);
  } catch (error) {
    console.error(`[session] could not delete a note in ${sessionDir}:`, error);
  }
  await rmdir(clipsDir).catch(() => undefined);
  try {
    // What a crash left of a note it cut short.
    if (readRemovedClips(sessionDir) === null) forgetRemovedClips(sessionDir);
  } catch (error) {
    console.error(`[session] could not look for a removal note in ${sessionDir}:`, error);
  }
  await rmdir(sessionDir).catch(() => undefined);
}
