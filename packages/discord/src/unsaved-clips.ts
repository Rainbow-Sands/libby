import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  getClosedSessionDirs,
  getSessionsMissingOnlyLateClips,
  startLateClipTranscription,
} from "@rainbot/db";
import { busyClips, removeSavedClips, saveUnsavedClips } from "./clip-files.ts";
import { getActiveSessions } from "./recording.ts";
import { recordingsDir } from "./recordings-dir.ts";

export const RETRY_INTERVAL_MS = 5 * 60_000;

// Clips that missed storage when their session stopped keep their files. This
// tries them again every few minutes while the bot runs, instead of leaving
// them for the next restart. A saved clip joins its session's transcription if
// that is still going, and otherwise is kept for "Transcribe N failed clips"
// (markSegmentReady), which Libby starts herself for a session that failed
// only because its clips were missing. Sessions still recording or closing are
// never touched: they save their own clips. Returns the stop function.
export function startUnsavedClipRetries({
  root = recordingsDir(),
  intervalMs = RETRY_INTERVAL_MS,
}: { root?: string; intervalMs?: number } = {}): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  // Waits for one pass before timing the next, so slow passes never overlap.
  const schedule = () => {
    timer = setTimeout(() => {
      void retryUnsavedClips(root).then(() => {
        if (!stopped) schedule();
      });
    }, intervalMs);
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// One pass over every closed session with files left on disk. Goes by the
// directories, not the servers the bot is in, so audio from a server it has
// left is saved too. Never rejects.
export async function retryUnsavedClips(root: string): Promise<void> {
  const guildIds = await readdir(root).catch(() => []);
  for (const guildId of guildIds) {
    for (const sessionId of await readdir(path.join(root, guildId)).catch(() => [])) {
      try {
        await retrySession(guildId, sessionId);
      } catch (error) {
        console.error(`[clips] could not retry unsaved clips of session ${sessionId}:`, error);
      }
    }
  }
  await transcribeLateSessions();
}

async function retrySession(guildId: string, sessionId: string): Promise<void> {
  // Asked right before each session: earlier ones may have taken a while.
  const [closed] = await getClosedSessionDirs(guildId, [sessionId]);
  if (!closed) return;
  // Closed elsewhere (the failures page) while this process still holds it:
  // its own shutdown comes first.
  if (getActiveSessions().some((session) => session.sessionId === sessionId)) return;
  await saveUnsavedClips(sessionId, null, closed.sessionDir, {
    skip: busyClips,
    singleAttempt: true,
  });
  await removeSavedClips(sessionId, closed.sessionDir);
}

// Asks the database rather than going by this pass's clips, so a session
// whose clips startup recovery saved, or whose start a restart cut short, is
// started too. It waits until none of the session's clips is left on disk:
// what remains of them is saved, or lost for good.
async function transcribeLateSessions(): Promise<void> {
  try {
    for (const { id, sessionDir } of await getSessionsMissingOnlyLateClips()) {
      if (await hasClipsLeft(sessionDir)) continue;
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
