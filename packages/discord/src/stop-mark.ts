import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { startFailed, startWasUnderway } from "./failed-start.ts";
import { closedSessions, getActiveSessions, wasStartedHere } from "./recording.ts";
import { readRemovedClips, replaceNote } from "./removed-clips.ts";
import { noteDirs, otherSessionDir, recordingsDirs } from "./recordings-dir.ts";

// Notes on the bot's disk, next to a session's clips, that keep a restart from
// recording people who stopped Libby. The database may be down for the whole of
// a stop, and the session's row then still says `recording`. They are written
// synchronously, so they are there before anyone is told that the recording
// ended, and removed once the session is closed in the database. When the
// session's own disk refuses one, it goes to the same place in the other
// recordings folder (otherSessionDir), and whoever reads them looks in both.

// The recording has ended: {"stoppedAt": "<ISO time>" or null when that isn't
// known, "recordedUntil": "<ISO time>" if she last recorded at another time than
// that, "unexplained": true if people should still be told why}. Every ending
// writes it, except a shutdown of the bot itself.
const STOPPED = "stopped.json";
// Someone asked for that while nobody could check whether they may, as
// {"userIds": [...]}. Recovery checks it before it joins voice again.
const ASKED = "stop-asked.json";

export interface StopMark {
  // The session's end in the database, which may be later than the last recording.
  stoppedAt: Date | null;
  // For how long it lasted, as people are told. Not set when it is the same.
  recordedUntil?: Date;
  unexplained: boolean;
}

export interface EndedRecording extends StopMark {
  // /start reported a problem for it, so as far as anyone knows it never began.
  startFailed: boolean;
}

// Works without a session being recorded. The first mark stays: a recording
// ends once. Never throws: a stop goes on without its mark, and calls this again
// each time it is tried again, for a disk that refused it. The mark survives a
// crash of the bot at once, and a power cut as soon as the disk has it, which
// nothing waits for: a slow disk must not hold up leaving voice.
export function markStopped(
  sessionDir: string,
  stoppedAt: Date | null,
  { unexplained = false, recordedUntil }: { unexplained?: boolean; recordedUntil?: Date } = {},
): void {
  const mark = JSON.stringify({
    stoppedAt: stoppedAt?.toISOString() ?? null,
    ...(recordedUntil &&
      recordedUntil.getTime() !== stoppedAt?.getTime() && {
        recordedUntil: recordedUntil.toISOString(),
      }),
    ...(unexplained && { unexplained }),
  });
  try {
    writeSomewhere(sessionDir, (directory) => {
      const file = path.join(directory, STOPPED);
      mkdirSync(directory, { recursive: true });
      try {
        writeFileSync(file, mark, { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // What a full disk left of an earlier try.
        if (parseMark(readFileSync(file, "utf8")) === null) writeFileSync(file, mark);
      }
      void flush(file, directory);
    });
  } catch (error) {
    console.error(`[session] could not mark the stop in ${sessionDir}:`, error);
  }
}

// In the session's directory, or in the other place when its disk refuses. Throws
// when neither takes it.
function writeSomewhere(sessionDir: string, write: (directory: string) => void): void {
  try {
    write(sessionDir);
  } catch (error) {
    const other = otherSessionDir(sessionDir);
    // Without its directory the session is closed, and needs no note any more.
    if (!other || (error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    console.error(`[session] ${sessionDir} takes no note, using ${other}:`, error);
    write(other);
  }
}

// The files being flushed, and whether one was written again meanwhile. One
// flush of each at a time: they share a few threads with everything else that
// reads a file or looks up a host, and a slow disk would take them all.
const flushing = new Map<string, { again: boolean }>();

// Only flushes what is there by then, so a late one neither brings back a note
// nor overwrites a newer one.
async function flush(file: string, directory: string): Promise<void> {
  const running = flushing.get(file);
  if (running) {
    running.again = true;
    return;
  }
  const state = { again: true };
  flushing.set(file, state);
  try {
    while (state.again) {
      state.again = false;
      await flushOnce(file, directory);
    }
  } finally {
    flushing.delete(file);
  }
}

async function flushOnce(file: string, directory: string): Promise<void> {
  try {
    for (const name of [file, directory]) {
      const handle = await open(name, "r");
      await handle.sync().finally(() => handle.close());
    }
  } catch (error) {
    // The session was closed already, or the request taken back, and the note removed.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    console.error(`[session] could not flush ${file}:`, error);
  }
}

// Written for every /stop, also one that turns out not to be allowed. So nothing
// waits for the disk to have it, as with markStopped.
function writeAskers(sessionDir: string, userIds: readonly string[]): void {
  writeSomewhere(sessionDir, (directory) => {
    if (directory !== sessionDir) mkdirSync(directory, { recursive: true });
    replaceNote(directory, ASKED, { userIds });
    void flush(path.join(directory, ASKED), directory);
    // Who is no longer on the list must not be on the other one.
    for (const place of noteDirs(sessionDir)) if (place !== directory) remove(place, ASKED);
  });
}

// The one check before Libby joins voice again for a session: what a note on
// disk says about its end, or null when it hasn't ended. A damaged mark still
// counts, and so do the note about strangers' clips, which are only removed
// once the recording has ended, and the note of a /start that failed, for its
// own run. Throws when the disk fails to say, which may pass: don't join voice
// until it answers.
export function recordingHadEnded(sessionDir: string, runId: string): EndedRecording | null {
  // Nobody needs to be told why it ended when they know that /start didn't work.
  if (startFailed(sessionDir, runId)) {
    return { stoppedAt: null, unexplained: startWasUnderway(sessionDir), startFailed: true };
  }
  const mark = readStopMark(sessionDir);
  if (mark) return { ...mark, startFailed: false };
  return readRemovedClips(sessionDir)
    ? { stoppedAt: null, unexplained: false, startFailed: false }
    : null;
}

export function readStopMark(sessionDir: string): StopMark | null {
  const texts = readNotes(sessionDir, STOPPED);
  if (!texts.length) return null;
  const mark = texts.map(parseMark).find((parsed) => parsed !== null);
  if (mark) return mark;
  console.error(`[session] the mark of a stop in ${sessionDir} is damaged`);
  return { stoppedAt: null, unexplained: false };
}

// When the recording was stopped, or null when nothing says so. For closing a
// session, which waits for no note, so a disk that fails to say is only logged.
export function readStopTime(sessionDir: string): Date | null {
  try {
    return readStopMark(sessionDir)?.stoppedAt ?? null;
  } catch (error) {
    console.error(`[session] could not read when ${sessionDir} was stopped:`, error);
    return null;
  }
}

// Null when it is damaged.
function parseMark(text: string): StopMark | null {
  try {
    const mark = JSON.parse(text) as Record<string, unknown>;
    const recordedUntil = parseTime(mark.recordedUntil);
    return {
      stoppedAt: parseTime(mark.stoppedAt),
      ...(recordedUntil && { recordedUntil }),
      unexplained: mark.unexplained === true,
    };
  } catch {
    return null;
  }
}

function parseTime(value: unknown): Date | null {
  const time = typeof value === "string" ? new Date(value) : null;
  return time && !Number.isNaN(time.getTime()) ? time : null;
}

// In either place. Throws when a disk fails to say and none has the note.
function readNotes(sessionDir: string, name: string): string[] {
  const found: string[] = [];
  const failures: unknown[] = [];
  for (const directory of noteDirs(sessionDir)) {
    try {
      found.push(readFileSync(path.join(directory, name), "utf8"));
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "ENOTDIR") failures.push(error);
    }
  }
  if (!found.length && failures.length) throw failures[0];
  return found;
}

// The server's sessions from before this process started that may still be
// open. Which of them are, only the database knows.
function earlierSessionDirs(guildId: string): string[] {
  return recordingsDirs().flatMap((dir) => listEarlierSessions(path.join(dir, guildId)));
}

function listEarlierSessions(root: string): string[] {
  const live = new Set(getActiveSessions().map(({ sessionId }) => sessionId));
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !live.has(entry.name) &&
          !wasStartedHere(entry.name) &&
          !closedSessions.has(entry.name),
      )
      .map((entry) => path.join(root, entry.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[session] could not list the sessions in ${root}:`, error);
    }
    return [];
  }
}

// Someone removed Libby from voice while recovery hadn't got to the server's
// sessions yet.
export function markEarlierSessionsStopped(guildId: string): void {
  for (const sessionDir of earlierSessionDirs(guildId)) markStopped(sessionDir, null);
}

// Someone asked to stop one of those sessions (null for /stop, which names none).
// Returns whether a restart would know of it.
export function noteStopAsked(
  guildId: string,
  userId: string,
  sessionId: string | null = null,
): boolean {
  const noted = earlierSessionDirs(guildId)
    .filter((sessionDir) => sessionId === null || path.basename(sessionDir) === sessionId)
    .map((sessionDir) => noteAsker(sessionDir, userId));
  return noted.length > 0 && noted.every(Boolean);
}

// Someone asked to stop this session. Returns whether the disk took that, so that
// a restart knows of it too. Never throws.
export function noteAsker(sessionDir: string, userId: string): boolean {
  try {
    const userIds = readStopAskers(sessionDir);
    if (!userIds.includes(userId)) {
      writeAskers(sessionDir, [...userIds, userId]);
    }
    return true;
  } catch (error) {
    console.error(`[session] could not note who asked for a stop in ${sessionDir}:`, error);
    return false;
  }
}

// Throws when the disk fails to say, like recordingHadEnded.
export function readStopAskers(sessionDir: string): string[] {
  const asked = readNotes(sessionDir, ASKED).flatMap((text) => {
    try {
      const { userIds } = JSON.parse(text) as { userIds?: unknown };
      if (Array.isArray(userIds) && userIds.every((id) => typeof id === "string")) return userIds;
    } catch {
      // Below.
    }
    console.error(`[session] the note of who asked for a stop in ${sessionDir} is damaged`);
    return [];
  });
  return [...new Set(asked)];
}

// Forgets everyone else who asked, once they turned out not to be allowed to:
// they must not end the session later because they were given a role since.
export function keepStopAskers(sessionDir: string, userIds: readonly string[]): void {
  try {
    if (userIds.length > 0) writeAskers(sessionDir, userIds);
    else forgetStopAskers(sessionDir);
  } catch (error) {
    console.error(`[session] could not note who still asks for a stop in ${sessionDir}:`, error);
  }
}

// The same for all of them.
export function forgetStopAskers(sessionDir: string): void {
  for (const directory of noteDirs(sessionDir)) {
    remove(directory, ASKED);
    remove(directory, `${ASKED}.tmp`);
  }
}

// Once the session is closed in the database.
export function removeStopNotes(sessionDir: string): void {
  closedSessions.add(path.basename(sessionDir));
  for (const directory of noteDirs(sessionDir)) remove(directory, STOPPED);
  forgetStopAskers(sessionDir);
  const other = otherSessionDir(sessionDir);
  if (!other) return;
  try {
    rmdirSync(other);
  } catch {
    // Not there, which is usual, or it holds something.
  }
}

// One left behind in a closed session does no harm, and unsaved-clips.ts
// removes it later.
function remove(sessionDir: string, name: string): void {
  try {
    rmSync(path.join(sessionDir, name), { force: true });
  } catch (error) {
    console.error(`[session] could not remove ${name} in ${sessionDir}:`, error);
  }
}
