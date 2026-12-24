import {
  endExpiredWait,
  listAudioReminders,
  listExpiredWaits,
  markAudioReminded,
} from "@rainbot/db";
import { audioObjectPrefix, getAudioStorage } from "@rainbot/storage";
import { sendAudioReminder } from "./audio-reminder.ts";

export const AUDIO_SWEEP_MS = 60 * 60_000;
// Storage is asked about a waiting session's audio once a day: it may take
// deleted files back, and a wrong bucket may be corrected.
const LOOK_AGAIN_MS = 24 * 60 * 60_000;
const STORAGE_ANSWER_MS = 60_000;

const lookedAt = new Map<string, number>();
let sweeping = false;

// For sessions waiting for billing while their audio gets old. Never throws,
// and never runs beside itself: the next sweep tries again.
export async function sweepAudioWaits(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    await attempt("look for reminders to send", sendReminders);
    await attempt("check waiting sessions whose audio may have expired", endExpiredWaits);
  } finally {
    sweeping = false;
  }
}

async function attempt(what: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(`[audio] could not ${what}; will try again:`, error);
  }
}

async function sendReminders(): Promise<void> {
  const campaigns = new Set((await listAudioReminders()).map(({ campaignId }) => campaignId));
  for (const campaignId of campaigns) {
    // Asked again right before sending: someone may have subscribed meanwhile.
    for (const reminder of await listAudioReminders(campaignId)) {
      await attempt(`remind channel ${reminder.channelId}`, () =>
        sendAudioReminder(reminder, markAudioReminded),
      );
    }
  }
}

async function endExpiredWaits(): Promise<void> {
  const waits = await listExpiredWaits();
  const waiting = new Set(waits.map(({ sessionId }) => sessionId));
  for (const sessionId of lookedAt.keys()) if (!waiting.has(sessionId)) lookedAt.delete(sessionId);
  for (const wait of waits) {
    const { sessionId, audioObjectKeys } = wait;
    if (Date.now() - (lookedAt.get(sessionId) ?? 0) < LOOK_AGAIN_MS) continue;
    const storage = getAudioStorage();
    // Throws when storage can't say: nothing is given up then, and the rest
    // would get no answer either.
    const prefix = audioObjectPrefix(sessionId);
    const missing = await storage.findMissing(prefix, audioObjectKeys, STORAGE_ANSWER_MS);
    lookedAt.set(sessionId, Date.now());
    if (missing.length < audioObjectKeys.length) continue;
    if (await endExpiredWait(wait, storage.bucket)) {
      console.warn(
        `[audio] session ${sessionId}: all of its audio expired while it waited for billing`,
      );
    }
  }
}
