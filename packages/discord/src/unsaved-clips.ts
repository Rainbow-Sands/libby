import path from "node:path";
import {
  getClosedSessionDirs,
  getOverdueClips,
  getSessionsMissingOnlyLateClips,
  LOST_CLIP_MESSAGE,
  markSegmentAudioFailed,
  startLateClipTranscription,
} from "@rainbot/db";
import { isSilent, readdir } from "./disk.ts";
import {
  busyClips,
  finishRemovingClips,
  removeSavedClips,
  RetryPass,
  saveUnsavedClips,
  shuffled,
} from "./clip-files.ts";
import { findRecordingsDisk, isClipFolderMissing } from "./clip-folder.ts";
import { clearDeletedSessions } from "./deleted-sessions.ts";
import { forgetFailedStart, forgetUnsavedStart } from "./failed-start.ts";
import { getActiveSessions, getUnfinishedShutdowns } from "./recording.ts";
import { readRemovedClips } from "./removed-clips.ts";
import { checkRecordingsFolder } from "./recordings-check.ts";
import { recordingsDirs } from "./recordings-dir.ts";
import { removeStopNotes } from "./stop-mark.ts";
import { noteUndeletedClips } from "./undeleted-clips.ts";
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
  roots,
  intervalMs = RETRY_INTERVAL_MS,
  signal,
}: { roots?: readonly string[]; intervalMs?: number; signal?: AbortSignal } = {}): void {
  if (signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout>;
  // Waits for one pass before timing the next, so slow passes never overlap.
  const schedule = () => {
    timer = setTimeout(() => {
      void retryUnsavedClips(roots ?? recordingsDirs(), signal).then(async () => {
        await checkRecordingsFolder();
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
export async function retryUnsavedClips(
  recordings: string | readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const roots = [recordings].flat();
  for (const root of roots) await clearDeletedSessions(root);
  await finishShutdowns();
  for (const root of roots) await noteAllUnusedClips(root);
  const pass = new RetryPass(signal);
  const sessions = (await Promise.all(roots.map(listSessionDirs))).flat();
  for (const { root, guildId, sessionId } of shuffled(sessions)) {
    if (pass.over) break;
    // The other folder's sessions don't wait for a disk that hangs.
    if (isSilent(root)) continue;
    try {
      await retrySession(root, guildId, sessionId, pass);
    } catch (error) {
      pass.failed();
      console.error(`[clips] could not retry unsaved clips of session ${sessionId}:`, error);
    }
  }
  await noteUndeletedClips();
  await settleLostClips(signal);
  await transcribeLateSessions(signal);
}

// How long a closed session waits for clips whose folder is missing.
const LOST_FOLDER_MS = 24 * 60 * 60_000;

// A session whose folder is gone for good would wait for its clips forever, and
// has no directory for the pass to find. After a day they become gaps, and the
// session goes on without them, or fails when it has no others. In a session that
// is over, the pages then stop saying that she keeps trying. They are not
// discarded: should the folder turn up, the pass still saves them. They wait for
// as long as the whole disk is missing, or may be. Never rejects.
async function settleLostClips(signal?: AbortSignal): Promise<void> {
  const settled = new Map<string, number>();
  try {
    for (const clip of await getOverdueClips(LOST_FOLDER_MS)) {
      if (signal?.aborted) return;
      const { sessionId, runId, segmentId, sessionDir, recordingsDisk, timestamp } = clip;
      try {
        if (findRecordingsDisk(sessionDir, recordingsDisk) !== "there") continue;
        if (!isClipFolderMissing(sessionDir, new Date(timestamp))) continue;
        await markSegmentAudioFailed(sessionId, runId, segmentId, LOST_CLIP_MESSAGE);
        settled.set(sessionDir, (settled.get(sessionDir) ?? 0) + 1);
      } catch (error) {
        console.error(`[clips] could not settle lost clip ${segmentId}:`, error);
      }
    }
  } catch (error) {
    console.error("[clips] could not look for lost clips:", error);
  }
  for (const [sessionDir, clips] of settled) {
    console.error(`[clips] gave up waiting for ${clips} clip(s): ${sessionDir} is gone`);
  }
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

async function listSessionDirs(
  root: string,
): Promise<{ root: string; guildId: string; sessionId: string }[]> {
  const guildIds = await readdir(root).catch(() => []);
  const sessions = await Promise.all(
    guildIds.map(async (guildId) =>
      (await readdir(path.join(root, guildId)).catch(() => [])).map((sessionId) => ({
        root,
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
  let sessions: Awaited<ReturnType<typeof getSessionsMissingOnlyLateClips>>;
  try {
    sessions = await getSessionsMissingOnlyLateClips();
  } catch (error) {
    console.error("[clips] could not look for sessions with late clips:", error);
    return;
  }
  for (const { id, sessionDir, recordingsDisk } of sessions) {
    if (signal?.aborted) return;
    try {
      // Nor one with clips still to be removed: they may be stored already.
      if (readRemovedClips(sessionDir) || (await mayHaveClipsLeft(sessionDir, recordingsDisk)))
        continue;
      const runId = await startLateClipTranscription(id);
      if (runId) console.log(`[clips] transcribing the late clips of session ${id} (run ${runId})`);
    } catch (error) {
      console.error(`[clips] could not start transcribing the late clips of ${id}:`, error);
    }
  }
}

async function mayHaveClipsLeft(
  sessionDir: string,
  recordingsDisk: string | null,
): Promise<boolean> {
  try {
    return (await readdir(path.join(sessionDir, "clips"))).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // A session's folder goes once its clips are saved.
  if (findRecordingsDisk(sessionDir, recordingsDisk) !== "missing") return false;
  console.error(`[clips] not transcribing late clips: the disk of ${sessionDir} is missing`);
  return true;
}
