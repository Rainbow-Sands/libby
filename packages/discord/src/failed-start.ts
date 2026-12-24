import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
  addUnfinishedShutdown,
  type FinishShutdown,
  getActiveSession,
  getUnfinishedShutdowns,
  removeUnfinishedShutdown,
  type ShutdownResult,
  wasStartedHere,
} from "./recording.ts";
import { noteDirs } from "./recordings-dir.ts";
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
  for (const directory of noteDirs(sessionDir)) {
    const file = noteFile(directory);
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${file}.tmp`, note, { flush: true });
      renameSync(`${file}.tmp`, file);
      return;
    } catch (error) {
      // The session is still closed while this process runs.
      console.error(
        `[start] could not note in ${directory} that ${sessionId} never started:`,
        error,
      );
    }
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

// The run whose start failed, null without a note.
function readNote(sessionDir: string): { runId: string | "damaged"; underway: boolean } | null {
  const file = findNote(sessionDir);
  if (!file) return null;
  const json = readFileSync(file, "utf8");
  try {
    const { runId, underway } = JSON.parse(json) as { runId?: string; underway?: boolean };
    return { runId: runId ?? "damaged", underway: underway === true };
  } catch {
    return { runId: "damaged", underway: false };
  }
}

// Throws when a disk fails to say and the other has no note.
function findNote(sessionDir: string): string | null {
  const failures: unknown[] = [];
  for (const file of noteDirs(sessionDir).map(noteFile)) {
    try {
      if (statSync(file, { throwIfNoEntry: false })) return file;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
  return null;
}

// The directories of those this process still waits for (closeFailedStart). It
// removes their notes itself.
const waitedFor = new Set<string>();

// Clears what a failed /start left on disk when its session never reached the
// database and the bot restarted before closeFailedStart was sure of that.
export async function forgetUnsavedStart(sessionDir: string): Promise<void> {
  if (waitedFor.has(sessionDir)) return;
  const runId = readNote(sessionDir)?.runId;
  if (runId === undefined || runId === "damaged") return;
  // This process wrote it, and takes it away itself once it is done with that.
  if (wasStartedHere(path.basename(sessionDir))) return;
  const file = findNote(sessionDir);
  if (file && Date.now() - statSync(file).mtimeMs < LATE_COMMIT_MS) return;
  if (!(await getProcessingRun(runId))) forgetFailedStart(sessionDir);
}

// Once Libby records. The directory stays: her clips go there.
export function forgetStartUnderway(sessionDir: string): void {
  for (const directory of noteDirs(sessionDir)) {
    try {
      rmSync(noteFile(directory), { force: true });
    } catch (error) {
      // A restart would end this recording instead of resuming it.
      console.error(`[start] could not delete the note in ${directory}:`, error);
    }
  }
}

// Only once the session is closed. Takes the directory along when nothing else
// is in it. Does nothing for a session without the note.
export function forgetFailedStart(sessionDir: string): void {
  waitedFor.delete(sessionDir);
  for (const directory of noteDirs(sessionDir)) forgetNoteIn(directory);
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
