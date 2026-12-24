import type { Client, Message } from "discord.js";
import { randomBytes } from "node:crypto";
import { getRecentlyStoppedRecordings, isDatabaseUnreachable } from "@rainbot/db";
import { formatDuration } from "./commands/replies.ts";
import { isRefusedByDiscord, postUntilSent } from "./post-retry.ts";
import { getActiveSession } from "./recording.ts";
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

// Tells everyone, in the channel that knows of the recording, that it stopped
// because of someone's earlier request, which only that person was answered.
// Says at once that it stopped, like /stop, and what becomes of it once `tell`
// is called, which may be again. Without an outcome yet, it is being saved.
//
// Tried until Discord takes it, and posted once: with a nonce, Discord doesn't
// post again what it took from a try whose answer got lost.
export function postStopped(
  client: Client,
  guildId: string,
  sessionId: string,
  findChannelId: () => Promise<string | null>,
  {
    durationMs,
    outcome = null,
    // Said instead, when another recording made it stop.
    madeWay = null,
  }: { durationMs?: number; outcome?: StopOutcome | null; madeWay?: string | null } = {},
): { tell: (outcome: StopOutcome) => void } {
  const lasted =
    durationMs === undefined ? "" : ` The session lasted ${formatDuration(durationMs)}.`;
  const nonce = randomBytes(12).toString("hex");
  let latest = outcome;
  let message: Message | null = null;

  const say = async () => {
    const saying = latest;
    const { note } = saying ? await readStopNote(saying, sessionId) : { note: SAVING_NOTE };
    const content = `${madeWay ?? "Recording stopped."}${lasted}${note ? ` ${note}` : ""}`;
    const allowedMentions = { parse: [] };
    if (!message) {
      const channelId = await findChannelId();
      const channel = channelId === null ? null : await client.channels.fetch(channelId);
      if (!channel?.isSendable()) return;
      message = await channel.send({ content, allowedMentions, nonce, enforceNonce: true });
    }
    // Also when Discord answers with what it took from an earlier try.
    if (message.content !== content) message = await message.edit({ content, allowedMentions });
    if (saying) await outcomeTold(sessionId, saying);
  };
  const sayUntilSent = () =>
    postUntilSent(`the stop of ${sessionId}`, say, {
      // Not anew about an old recording once another began.
      wanted: () => message !== null || madeWay !== null || !getActiveSession(guildId),
      hopeless: isRefusedByDiscord,
    });
  // One at a time, so the last word stays.
  let work = sayUntilSent();
  return {
    tell: (next) => {
      latest = next;
      // One that was never posted isn't posted later.
      work = work.then(() => (message ? sayUntilSent() : undefined));
    },
  };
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
