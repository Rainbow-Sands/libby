import type { Client } from "discord.js";
import { getRecentlyStoppedRecordings, isDatabaseUnreachable } from "@rainbot/db";
import { closeRecordingNotice, type CloseNoticeOptions } from "./recording-notice.ts";
import {
  outcomeTold,
  readStopNote,
  readStopOutcome,
  SAVING_NOTE,
  stopNote,
  type ReadOutcomeOptions,
  type StopOutcome,
} from "./stop-outcome.ts";

// Says in the recording's notice what became of it. Never rejects.
export async function reportOutcome(
  client: Client,
  { runId, sessionId }: { runId: string; sessionId: string },
  outcome: StopOutcome,
  options?: CloseNoticeOptions,
): Promise<void> {
  const { note, noTranscript } = await readStopNote(outcome, sessionId);
  if (await closeRecordingNotice(client, runId, note, { ...options, noTranscript })) {
    await outcomeTold(sessionId, outcome);
  }
}

// What became of a session that closed while some of its uploads were still
// going (uploadsLeft), once they have ended. Null when there were none, or it
// can't be read. Never rejects.
export async function outcomeAfterUploads(
  uploads: Promise<void> | null,
  sessionId: string,
  sessionDir: string,
  options?: ReadOutcomeOptions,
): Promise<StopOutcome | null> {
  if (!uploads) return null;
  await uploads;
  const outcome = await readStopOutcome(sessionId, sessionDir, options);
  return outcome === "unknown" ? null : outcome;
}

// At startup: a restart between closing a session and saying what became of
// it leaves its notice at "saving", or still offering its button. Sessions still
// open are recovery's. Waits for a database that is away. Never rejects.
export async function finishStoppedNotices(client: Client, retryMs = 30_000): Promise<void> {
  try {
    for (const recording of await listWhenReachable(retryMs)) {
      const outcome = await readStopOutcome(recording.sessionId, recording.sessionDir);
      await reportOutcome(client, recording, outcome, {
        onlyIfSaying: [SAVING_NOTE, stopNote("unclosed")],
      });
    }
  } catch (error) {
    console.error("[notice] could not finish the notices of stopped recordings:", error);
  }
}

async function listWhenReachable(retryMs: number) {
  for (;;) {
    try {
      return await getRecentlyStoppedRecordings();
    } catch (error) {
      if (!isDatabaseUnreachable(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}
