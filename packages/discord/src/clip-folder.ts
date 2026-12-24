import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "./disk.ts";
import { writeNote } from "./removed-clips.ts";

// Whether a clip that isn't there is really gone. A clip's local file is the
// only copy of its audio until it is uploaded, and the disk with the recordings
// may only be missing for now, for example not mounted. Its files must still
// have their place in the database when it is back.

// Beside clips/ in a session's directory that had to be made again while the
// session went on: {"at": "<ISO time>"}. Clips from before then were in another.
const MADE_AGAIN = "folder-made-again.json";

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

// Throws when the disk fails to say.
function isThere(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

// Folders already said to be missing, as they are looked at every few minutes.
const reported = new Set<string>();

function report(about: string, what: string): void {
  if (reported.has(about)) return;
  reported.add(about);
  console.error(
    `[clips] ${what}. Is the disk with the recordings mounted? Libby keeps the session's unsaved clips in the database until it is back`,
  );
}

// Whether the folder that a clip recorded at this time was in is missing, which
// says nothing about the clip. Without a time, whether any was in another one.
// Throws when the disk fails to say.
export function isClipFolderMissing(sessionDir: string, recordedAt?: Date): boolean {
  const clips = path.join(sessionDir, "clips");
  if (!isThere(clips)) {
    report(sessionDir, `the folder ${clips} is missing`);
    return true;
  }
  const madeAgainAt = readMadeAgainAt(sessionDir);
  if (madeAgainAt === null) {
    reported.delete(sessionDir);
    return false;
  }
  if (recordedAt && recordedAt >= madeAgainAt) return false;
  report(sessionDir, `the folder ${clips} was missing until ${madeAgainAt.toISOString()}`);
  return true;
}

// Null when it wasn't. A damaged note counts for every clip.
function readMadeAgainAt(sessionDir: string): Date | null {
  let json: string;
  try {
    json = readFileSync(path.join(sessionDir, MADE_AGAIN), "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const at = new Date((JSON.parse(json) as { at: string }).at);
    if (!Number.isNaN(at.getTime())) return at;
  } catch {
    // Below.
  }
  return new Date(8.64e15);
}

// For a session about to record. `goesOn`: it recorded before, so its folder
// should be there. The note comes first: with the folder and no note, every
// earlier clip would count as gone.
export function makeClipFolder(sessionDir: string, goesOn: boolean): void {
  const clips = path.join(sessionDir, "clips");
  if (goesOn && !isThere(clips)) {
    report(sessionDir, `the folder ${clips} was missing, and is made again`);
    mkdirSync(sessionDir, { recursive: true });
    writeNote(sessionDir, MADE_AGAIN, { at: new Date().toISOString() });
  }
  mkdirSync(clips, { recursive: true });
}

// From here on a clip without a file is one whose file was lost, however soon
// the bot dies: one without audio has a file that is too short.
// Empty, unless the encoder was faster. A failure is only logged: the encoder
// will most likely fail as well.
export function makeClipFile(clipPath: string): void {
  try {
    writeFileSync(clipPath, "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    console.error(`[session] could not make the file ${clipPath}:`, error);
  }
}

// Once no clip waits for the earlier folder any more.
export function forgetFolderMadeAgain(sessionDir: string): void {
  rmSync(path.join(sessionDir, MADE_AGAIN), { force: true });
}

// In the root of the recordings: {"id": "<uuid>"}. Libby makes the folders of
// servers and sessions again whenever she needs one, also on an empty mount
// point, so only this tells one disk from another.
const DISK = "recordings-disk.json";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Null without one, or when what it says makes no sense: the next session then
// gives the disk a new id. Throws when the disk fails to say.
function readDiskId(root: string): string | null {
  try {
    const note = JSON.parse(readFileSync(path.join(root, DISK), "utf8")) as { id?: unknown } | null;
    return typeof note?.id === "string" && UUID.test(note.id) ? note.id : null;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return null;
    throw error;
  }
}

// For a session that starts: the disk it will be recorded on, which gets an id
// if it has none. Null when the disk refuses; the session starts all the same.
export function nameRecordingsDisk(root: string): string | null {
  try {
    const known = readDiskId(root);
    if (known) return known;
    mkdirSync(root, { recursive: true });
    const id = randomUUID();
    writeNote(root, DISK, { id });
    return id;
  } catch (error) {
    console.error(`[clips] could not name the disk with the recordings in ${root}:`, error);
    return null;
  }
}

// Whether the disk a session was recorded on is there now. "unknown" when the
// session doesn't say which it was, and nothing shows that it is missing. Throws
// when the disk fails to say.
export function findRecordingsDisk(
  sessionDir: string,
  recordingsDisk: string | null,
): "there" | "missing" | "unknown" {
  const guildDir = path.dirname(sessionDir);
  if (recordingsDisk) {
    return readDiskId(path.dirname(guildDir)) === recordingsDisk ? "there" : "missing";
  }
  // Libby never deletes the folder of a server.
  return isThere(guildDir) ? "unknown" : "missing";
}

// For a clip without a file in a folder that is there: Libby may have made it on
// the mount point while the disk was missing before. Throws when the disk fails
// to say.
export function isRecordingsDiskMissing(
  sessionDir: string,
  recordingsDisk: string | null,
): boolean {
  if (findRecordingsDisk(sessionDir, recordingsDisk) !== "missing") return false;
  // Apart from what isClipFolderMissing says, which starts over once there is one.
  const root = path.dirname(path.dirname(sessionDir));
  report(
    `${sessionDir} on its disk`,
    `the disk that ${sessionDir} was recorded on isn't in ${root}`,
  );
  return true;
}

// At startup, before Libby goes on with the sessions the database has open: one
// that has recorded has its folder. She resumes without it, as a session that
// isn't recorded can never be recovered, but can't read any note in it.
export function warnAboutMissingFolders(sessionDirs: readonly string[]): void {
  const missing = sessionDirs.filter((sessionDir) => {
    try {
      return !isThere(path.join(sessionDir, "clips"));
    } catch {
      return true;
    }
  });
  if (!missing.length) return;
  console.error(
    `[recovery] the database has ${sessionDirs.length} open session(s) here, but the folders of ${missing.length} are missing: ${missing.join(", ")}. Is the disk with the recordings mounted (RECORDINGS_DIR)? What wasn't uploaded can't be saved until it is back, and if someone stopped a recording while the database was down, Libby can't know and records on`,
  );
}
