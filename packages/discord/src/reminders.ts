import type { Client } from "discord.js";
import {
  claimCampaignReminder,
  getCampaignCast,
  getCampaignReminder,
  getDueCampaignReminders,
  nextSessionAfter,
  REMINDER_LEAD_MS,
  type CampaignReminder,
} from "@rainbot/db";

const POLL_INTERVAL_MS = 60_000;

// Polls Postgres for sessions starting within the reminder lead time and posts
// one reminder per occurrence. The schedule lives in the database, so reminders
// survive restarts; occurrences that passed while the bot was down are skipped.
export function startReminderScheduler(bot: Client): void {
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      await sendDueReminders(bot, new Date());
    } catch (err) {
      console.error("[reminders] poll failed:", err);
    } finally {
      polling = false;
    }
  };
  setInterval(poll, POLL_INTERVAL_MS);
  void poll();
}

// Reminders claimed, or perhaps claimed (its answer may be lost), and not posted
// yet, by campaign: the session each is for, and the one after it.
const unposted = new Map<string, { occurrence: Date; next: Date }>();

export async function sendDueReminders(bot: Client, now: Date): Promise<void> {
  for (const [campaignId, reminder] of unposted) {
    await postClaimed(bot, campaignId, reminder, now).catch((error: unknown) =>
      console.error(`[reminders] still could not post reminder for ${campaignId}:`, error),
    );
  }

  const due = await getDueCampaignReminders(new Date(now.getTime() + REMINDER_LEAD_MS));
  for (const { campaignId, schedule, nextSessionAt: occurrence } of due) {
    try {
      const next = nextSessionAfter(schedule, occurrence > now ? occurrence : now);
      // Claim before sending so a reminder is posted once. Claiming also
      // assigns recap duty, unless the session started while the bot was down.
      const started = occurrence <= now;
      if (!started) unposted.set(campaignId, { occurrence, next });
      const claim = await claimCampaignReminder(campaignId, occurrence, next, !started);
      if (started) {
        if (claim.claimed) {
          console.warn(
            `[reminders] skipped reminder for campaign ${campaignId}: ` +
              `session at ${occurrence.toISOString()} already started`,
          );
        }
        continue;
      }
      await postClaimed(bot, campaignId, { occurrence, next }, now);
    } catch (error) {
      console.error(`[reminders] could not post reminder for ${campaignId}, trying again:`, error);
    }
  }
}

// Posts a claimed reminder and forgets it, or throws to have it tried at the
// next poll. Reads it again, since minutes may have passed: the channel, the
// schedule and who is on recap duty may be others now.
async function postClaimed(
  bot: Client,
  campaignId: string,
  { occurrence, next }: { occurrence: Date; next: Date },
  now: Date,
): Promise<void> {
  const reminder = occurrence > now ? await getCampaignReminder(campaignId) : null;
  // Not claimed after all (it is still due), rescheduled, or too late.
  if (
    reminder?.nextSessionAt?.getTime() === next.getTime() &&
    reminder.recapSessionAt?.getTime() === occurrence.getTime()
  ) {
    await postReminder(bot, reminder, occurrence, reminder.recapUserId);
  } else {
    console.warn(`[reminders] did not post reminder for ${campaignId}: it no longer applies`);
  }
  unposted.delete(campaignId);
}

async function postReminder(
  bot: Client,
  reminder: CampaignReminder,
  sessionAt: Date,
  recapUserId: string | null,
): Promise<void> {
  const channel = await bot.channels.fetch(reminder.channelId);
  if (!channel?.isSendable()) {
    throw new Error(`Channel ${reminder.channelId} is not available for messages`);
  }

  const players = await getCampaignCast(reminder.campaignId);
  const playerIds = players.map((p) => p.userId).filter((id) => id !== recapUserId);
  const timestamp = Math.floor(sessionAt.getTime() / 1000);
  const lines = [`⏰ The next **${reminder.campaignName}** session starts <t:${timestamp}:R>.`];
  if (recapUserId) {
    lines.push(`📜 Recap duty: <@${recapUserId}>. Can't make it? Run \`/skip-recapper\`.`);
  }
  if (playerIds.length > 0) lines.push(playerIds.map((id) => `<@${id}>`).join(" "));

  await channel.send({
    content: lines.join("\n"),
    // Discord takes a message with the same nonce only once, for the case that
    // it had posted one whose answer was lost.
    nonce: `${timestamp}-${reminder.campaignId.slice(0, 8)}`,
    enforceNonce: true,
    allowedMentions: { users: recapUserId ? [recapUserId, ...playerIds] : playerIds },
  });
}
