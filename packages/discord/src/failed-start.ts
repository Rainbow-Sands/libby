import path from "node:path";
import { getVoiceConnection } from "@discordjs/voice";
import {
  errorForLog,
  failProcessingRun,
  getProcessingRun,
  removeEmptyRecording,
  settleNoSpeechNotice,
  storedErrorMessage,
} from "@rainbot/db";
import { beginSessionShutdown, finishSessionShutdown } from "@rainbot/worker";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "./disk.ts";
import {
  addUnfinishedShutdown,
  type FinishShutdown,
  getActiveSession,
  getActiveSessions,
  getUnfinishedShutdowns,
  removeUnfinishedShutdown,
  type ShutdownResult,
  wasStartedHere,
} from "./recording.ts";
import { readPlaces, removeFromPlaces, writeSomewhere } from "./note-places.ts";
import { otherSessionDir } from "./recordings-dir.ts";
import { createShutdownFailures } from "./shutdown-failures.ts";

const FILE_NAME = "failed-start.json";
const noteFile = (sessionDir: string) => path.join(sessionDir, FILE_NAME);

// How long a session that isn't in the database may still turn up there: the
// commit of a /start whose connection broke can arrive late.
export const LATE_COMMIT_MS = 20 * 60_000;

export interface FailedStart {
  guildId: string;
  sessionId: string;
  runId: string;
  sessionDir: string;
}

// Tells recovery after a restart not to resume the session: Libby hadn't begun
// to record yet, or people were told that /start didn't work. Synchronous, so it
// is there before they are. It names the run, so it can only ever stand for this
// one start.
//
// "underway" while Libby still tries: after a restart people have to be told that
// she no longer does.
export function noteFailedStart(
  { sessionId, runId, sessionDir }: FailedStart,
  state: "failed" | "underway" = "failed",
): void {
  const note = JSON.stringify({ runId, ...(state === "underway" && { underway: true }) });
  try {
    writeSomewhere(sessionDir, [FILE_NAME], (directory) => {
      const file = noteFile(directory);
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${file}.tmp`, note, { flush: true });
      renameSync(`${file}.tmp`, file);
    });
  } catch (error) {
    // The session is still closed while this process runs.
    console.error(
      `[start] could not note in ${sessionDir} that ${sessionId} never started:`,
      error,
    );
  }
}

// Whether /start reported a problem for this session. Throws when the disk
// fails to say.
export function startFailed(sessionDir: string, runId: string): boolean {
  const noted = readNote(sessionDir)?.runId;
  // A damaged note still says that this session's /start failed.
  return noted === runId || noted === "damaged";
}

// Whether a restart cut that /start short, so that nobody knows yet.
export function startWasUnderway(sessionDir: string): boolean {
  return readNote(sessionDir)?.underway ?? false;
}

interface Note {
  // The run whose start failed.
  runId: string | "damaged";
  underway: boolean;
  writtenAt: number;
}

// Null without a note. Throws when a disk fails to say and the other has none.
function readNote(sessionDir: string): Note | null {
  const [own, other] = readPlaces(sessionDir, FILE_NAME, readNoteIn);
  return own ?? other ?? null;
}

function readNoteIn(file: string): Note | null {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const json = readFileSync(file, "utf8");
  const writtenAt = stat.mtimeMs;
  try {
    const { runId, underway } = JSON.parse(json) as { runId?: string; underway?: boolean };
    return { runId: runId ?? "damaged", underway: underway === true, writtenAt };
  } catch {
    return { runId: "damaged", underway: false, writtenAt };
  }
}

// The directories of those this process still waits for (closeFailedStart). It
// removes their notes itself.
const waitedFor = new Set<string>();

// Clears what a failed /start left on disk when its session never reached the
// database and the bot restarted before closeFailedStart was sure of that.
export async function forgetUnsavedStart(sessionDir: string): Promise<void> {
  if (waitedFor.has(sessionDir)) return;
  const note = readNote(sessionDir);
  if (!note || note.runId === "damaged") return;
  // This process wrote it, and takes it away itself once it is done with that.
  if (wasStartedHere(path.basename(sessionDir))) return;
  if (Date.now() - note.writtenAt < LATE_COMMIT_MS) return;
  if (!(await getProcessingRun(note.runId))) forgetFailedStart(sessionDir);
}

const FORGET_AGAIN_MS = 5_000;

// Once Libby records. The directory stays: her clips go there. With the note a
// restart would end this recording instead of resuming it, so it is tried until it is gone.
export function forgetStartUnderway(sessionDir: string, again = false): void {
  let left = false;
  removeFromPlaces(sessionDir, FILE_NAME, (directory, error) => {
    left = true;
    if (again) return;
    console.error(`[start] could not delete the note in ${directory} yet, trying again:`, error);
  });
  if (!left) return;
  setTimeout(() => {
    const id = path.basename(sessionDir);
    // It may have failed after all, which has a note of its own.
    if (waitedFor.has(sessionDir) || !getActiveSessions().some((s) => s.sessionId === id)) return;
    forgetStartUnderway(sessionDir, true);
  }, FORGET_AGAIN_MS).unref();
}

// Only once the session is closed. Takes the directory along when nothing else
// is in it. Does nothing for a session without the note.
export function forgetFailedStart(sessionDir: string): void {
  waitedFor.delete(sessionDir);
  forgetNoteIn(sessionDir);
  const other = otherSessionDir(sessionDir);
  if (other) forgetNoteIn(other);
}

function forgetNoteIn(sessionDir: string): void {
  if (!existsSync(noteFile(sessionDir))) return;
  try {
    rmSync(noteFile(sessionDir), { force: true });
  } catch (error) {
    // Harmless: a closed session is never resumed.
    console.error(`[start] could not delete the note in ${sessionDir}:`, error);
  }
  for (const dir of [path.join(sessionDir, "clips"), sessionDir]) {
    try {
      rmdirSync(dir);
    } catch {
      // Not there, or it holds something.
    }
  }
}

// Whether the session's directory holds no clip. Also false when the disk can't
// say.
export function hasNoClips(sessionDir: string): boolean {
  try {
    return readdirSync(path.join(sessionDir, "clips")).length === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

// The last step of closing a session in which nobody was recorded. It is taken
// away, so that no empty one is left on the web pages. One that holds something
// after all is processed like any other. Then the notes can go, this one last
// (forgetFailedStart).
export async function closeNeverStarted(
  { sessionId, runId, sessionDir }: FailedStart,
  stoppedAt: Date | null = null,
): Promise<void> {
  if (!hasNoClips(sessionDir) || !(await removeEmptyRecording(sessionId, runId))) {
    // "Didn't hear anyone speak" would only confuse.
    await settleNoSpeechNotice(sessionId);
    await finishSessionShutdown(sessionId, runId, stoppedAt ?? undefined);
  }
}

// Closes the session of a /start that failed, whether or not it got as far as
// the database, and keeps trying until that is certain: /stop, the next /start
// and unsaved-clips.ts call it again. It goes by this start's own ids, so it
// can't close another recording. Never rejects.
export function closeFailedStart(start: FailedStart): void {
  const { guildId, sessionId, runId, sessionDir } = start;
  waitedFor.add(sessionDir);
  noteFailedStart(start);
  // Joined, but nothing that would leave again was set up.
  if (!getActiveSession(guildId)) {
    try {
      getVoiceConnection(guildId)?.destroy();
    } catch (error) {
      console.error(`[start] could not leave voice in ${guildId}:`, error);
    }
  }

  const failedAt = performance.now();
  const giveUp = createShutdownFailures();
  const close = async (): Promise<ShutdownResult> => {
    try {
      // It got as far as registering itself: its own shutdown leaves voice.
      const active = getActiveSession(guildId);
      if (active?.sessionId === sessionId) {
        // First of all, whatever the database does: she must not go on
        // recording when people were told that it didn't work.
        await active
          .end()
          .catch((error: unknown) =>
            console.error(`[start] could not end session ${sessionId}:`, error),
          );
      }
      if (await getProcessingRun(runId)) {
        await beginSessionShutdown(sessionId, runId);
        await closeNeverStarted(start);
        console.log(`[start] closed session ${sessionId}, which never started`);
      } else if (performance.now() - failedAt < LATE_COMMIT_MS) {
        return { outcome: "nothing-open" };
      }
    } catch (error) {
      try {
        if (!giveUp(error)) throw error;
        await failProcessingRun(
          runId,
          `Session never started, and could not be closed: ${storedErrorMessage(error)}`,
        );
        console.error(
          `[start] gave up on closing session ${sessionId} and marked it failed:`,
          errorForLog(error),
        );
      } catch {
        console.error(
          `[start] could not close session ${sessionId} yet, trying later:`,
          errorForLog(error),
        );
        return { outcome: "unlisted" };
      }
    }
    for (const other of getUnfinishedShutdowns(guildId)) {
      // The session's own shutdown can't finish when only part of it was set up.
      if (other === finish || other.sessionId === sessionId) {
        removeUnfinishedShutdown(guildId, other);
      }
    }
    forgetFailedStart(sessionDir);
    return { outcome: "nothing-open" };
  };

  // Callers may overlap.
  let closing: Promise<ShutdownResult> | null = null;
  const finish: FinishShutdown = () => (closing ??= close().finally(() => (closing = null)));
  finish.unsure = true;
  finish.failedStart = true;
  addUnfinishedShutdown(guildId, finish);
  void finish();
}

// The database may be back by now. A failed start is in no one's way while it
// waits (open-recording.ts), so a new /start doesn't wait for it.
export function retryFailedStarts(guildId: string): void {
  for (const finish of getUnfinishedShutdowns(guildId)) {
    if (!finish.failedStart) continue;
    // An unhandled rejection would end the bot, and with it every recording.
    finish().catch((error: unknown) =>
      console.error(`[start] could not close a failed start in ${guildId}:`, error),
    );
  }
}
