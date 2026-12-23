import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  getClosedSessionDirs,
  getSessionsMissingOnlyLateClips,
  startLateClipTranscription,
} from "@rainbot/db";
import {
  busyClips,
  finishRemovingClips,
  removeSavedClips,
  RetryPass,
  saveUnsavedClips,
  shuffled,
} from "./clip-files.ts";
import { clearDeletedSessions } from "./deleted-sessions.ts";
import { forgetFailedStart, forgetUnsavedStart } from "./failed-start.ts";
import { getActiveSessions, getUnfinishedShutdowns } from "./recording.ts";
import { readRemovedClips } from "./removed-clips.ts";
import { recordingsDir } from "./recordings-dir.ts";
import { removeStopNotes } from "./stop-mark.ts";
import { noteAllUnusedClips } from "./unused-clips.ts";

export const RETRY_INTERVAL_MS = 5 * 60_000;

// Finishes what a session's end left undone, every few minutes while the bot
// runs, instead of leaving it for the next restart. It only saves; nothing
// here records or joins voice.
//
// First come the sessions that left voice while the database was down and are
// still open there (getUnfinishedShutdowns). Then the clips of closed sessions
// that missed storage and kept their files. A saved clip joins its session's
// transcription if that is still going, and otherwise is kept for "Transcribe
// N failed clips" (markSegmentReady), which Libby starts herself for a session
// that failed only because its clips were missing. Sessions still recording or
// closing save their own clips. Aborting the signal ends the retries.
export function startUnsavedClipRetries({
  root = recordingsDir(),
  intervalMs = RETRY_INTERVAL_MS,
  signal,
}: { root?: string; intervalMs?: number; signal?: AbortSignal } = {}): void {
  if (signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout>;
  // Waits for one pass before timing the next, so slow passes never overlap.
  const schedule = () => {
    timer = setTimeout(() => {
      void retryUnsavedClips(root, signal).then(() => {
        if (!signal?.aborted) schedule();
      });
    }, intervalMs);
  };
  schedule();
  signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
}

// One pass over every closed session with files left on disk, after deleting
// those of deleted sessions. Goes by the
// directories, not the servers the bot is in, so audio from a server it has
// left is saved too. Never rejects.
export async function retryUnsavedClips(root: string, signal?: AbortSignal): Promise<void> {
  await clearDeletedSessions(root);
  await finishShutdowns();
  await noteAllUnusedClips(root);
  const pass = new RetryPass(signal);
  for (const { guildId, sessionId } of shuffled(await listSessionDirs(root))) {
    if (pass.over) break;
    try {
      await retrySession(root, guildId, sessionId, pass);
    } catch (error) {
      pass.failed();
      console.error(`[clips] could not retry unsaved clips of session ${sessionId}:`, error);
    }
  }
  await transcribeLateSessions(signal);
}

// A shutdown still going is joined, not started twice.
async function finishShutdowns(): Promise<void> {
  await Promise.all(
    getUnfinishedShutdowns().map((finish) =>
      finish().catch((error: unknown) =>
        console.error("[clips] could not finish closing a session, trying again later:", error),
      ),
    ),
  );
}

async function listSessionDirs(root: string): Promise<{ guildId: string; sessionId: string }[]> {
  const guildIds = await readdir(root).catch(() => []);
  const sessions = await Promise.all(
    guildIds.map(async (guildId) =>
      (await readdir(path.join(root, guildId)).catch(() => [])).map((sessionId) => ({
        guildId,
        sessionId,
      })),
    ),
  );
  return sessions.flat();
}

async function retrySession(
  recordings: string,
  guildId: string,
  sessionId: string,
  pass: RetryPass,
): Promise<void> {
  // Asked right before each session: earlier ones may have taken a while.
  const [closed] = await getClosedSessionDirs(guildId, [sessionId]);
  if (!closed) {
    await forgetUnsavedStart(path.join(recordings, guildId, sessionId));
    return;
  }
  // Closed elsewhere (the failures page) while this process still holds it:
  // its own shutdown comes first.
  if (getActiveSessions().some((session) => session.sessionId === sessionId)) return;
  await finishRemovingClips(sessionId, closed.sessionDir);
  removeStopNotes(closed.sessionDir);
  await saveUnsavedClips(sessionId, null, closed.sessionDir, { skip: busyClips, pass });
  await removeSavedClips(sessionId, closed.sessionDir);
  forgetFailedStart(closed.sessionDir);
}

// Asks the database rather than going by this pass's clips, so a session
// whose clips startup recovery saved, or whose start a restart cut short, is
// started too. It waits until none of the session's clips is left on disk:
// what remains of them is saved, or lost for good. One set aside in unusable/
// can never be saved, so nothing waits for it.
async function transcribeLateSessions(signal?: AbortSignal): Promise<void> {
  try {
    for (const { id, sessionDir } of await getSessionsMissingOnlyLateClips()) {
      if (signal?.aborted) return;
      // Nor one with clips still to be removed: they may be stored already.
      if (readRemovedClips(sessionDir) || (await hasClipsLeft(sessionDir))) continue;
      const runId = await startLateClipTranscription(id);
      if (runId) console.log(`[clips] transcribing the late clips of session ${id} (run ${runId})`);
    }
  } catch (error) {
    console.error("[clips] could not start transcribing late clips:", error);
  }
}

async function hasClipsLeft(sessionDir: string): Promise<boolean> {
  try {
    return (await readdir(path.join(sessionDir, "clips"))).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
