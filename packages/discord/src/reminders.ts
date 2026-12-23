import type { Client, SendableChannels } from "discord.js";
import {
  claimCampaignReminder,
  getCampaignCast,
  getCampaignReminder,
  getClaimedCampaignReminders,
  getDueCampaignReminders,
  nextSessionAfter,
  REMINDER_LEAD_MS,
  type CampaignReminder,
} from "@rainbot/db";
import { isRefusedByDiscord } from "./post-retry.ts";

const POLL_INTERVAL_MS = 60_000;

// A reminder that was claimed, or perhaps claimed (the answer may be lost), and
// isn't known to be posted.
interface Unposted {
  occurrence: Date;
  // Discord may have it: "sent" by a try whose answer was lost, or, after a
  // restart, "unknown", since most are posted long before one.
  mayBePosted?: "sent" | "unknown";
}

// Polls Postgres for sessions starting within the reminder lead time and posts
// one reminder per occurrence. The schedule lives in the database, so reminders
// survive restarts; occurrences that passed while the bot was down are skipped.
export function startReminderScheduler(bot: Client): void {
  const poll = createReminderPoll(bot);
  let polling = false;
  const run = async () => {
    if (polling) return;
    polling = true;
    try {
      await poll(new Date());
    } catch (err) {
      console.error("[reminders] poll failed:", err);
    } finally {
      polling = false;
    }
  };
  setInterval(run, POLL_INTERVAL_MS);
  void run();
}

export function createReminderPoll(bot: Client): (now: Date) => Promise<void> {
  // By campaign. Each poll tries these again, until their session starts.
  const unposted = new Map<string, Unposted>();
  let recalled = false;

  return async (now) => {
    // Those claimed before a restart: it may have come before they were posted.
    if (!recalled) {
      for (const { campaignId, recapSessionAt } of await getClaimedCampaignReminders(now)) {
        if (!recapSessionAt) continue;
        unposted.set(campaignId, { occurrence: recapSessionAt, mayBePosted: "unknown" });
      }
      recalled = true;
    }
    for (const [campaignId, claimed] of unposted) {
      await postClaimed(bot, campaignId, claimed, now)
        .then((settled) => settled && unposted.delete(campaignId))
        .catch((error: unknown) =>
          console.error(`[reminders] still could not post reminder for ${campaignId}:`, error),
        );
    }

    const due = await getDueCampaignReminders(new Date(now.getTime() + REMINDER_LEAD_MS));
    for (const { campaignId, schedule, nextSessionAt: occurrence } of due) {
      // One poll's failure must not hold up other campaigns.
      try {
        const next = nextSessionAfter(schedule, occurrence > now ? occurrence : now);
        // Claim before sending, so that of several bots one posts it. Claiming
        // also assigns recap duty, unless the session started while the bot was down.
        const started = occurrence <= now;
        // The claim of an earlier poll may have come through after all.
        const triedBefore = unposted.get(campaignId)?.occurrence.getTime() === occurrence.getTime();
        const claimed: Unposted = { occurrence };
        if (!started) unposted.set(campaignId, claimed);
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
        if (!claim.claimed && !triedBefore) {
          unposted.delete(campaignId);
          continue;
        }
        if (await postClaimed(bot, campaignId, claimed, now)) unposted.delete(campaignId);
      } catch (error) {
        console.error(
          `[reminders] could not post reminder for ${campaignId}, trying again:`,
          error,
        );
      }
    }
  };
}

// Posts a claimed reminder. Says whether that settled it, and throws to have it
// tried at the next poll. Reads it again, since minutes may have passed: the
// channel, the schedule and who is on recap duty may be others now.
async function postClaimed(
  bot: Client,
  campaignId: string,
  claimed: Unposted,
  now: Date,
): Promise<boolean> {
  const { occurrence } = claimed;
  const reminder = occurrence > now ? await getCampaignReminder(campaignId) : null;
  // Its claim never reached the database: it is still due.
  if (reminder?.nextSessionAt?.getTime() === occurrence.getTime()) return false;
  if (!reminder || !isStillFor(reminder, occurrence)) {
    // After a restart it was most likely posted before it was moved.
    if (claimed.mayBePosted !== "unknown") {
      console.warn(`[reminders] did not post reminder for ${campaignId}: it no longer applies`);
    }
    return true;
  }

  const channel = await bot.channels.fetch(reminder.channelId);
  if (!channel?.isSendable()) {
    throw new Error(`Channel ${reminder.channelId} is not available for messages`);
  }
  if (claimed.mayBePosted) {
    const posted = await findReminder(channel, reminder, occurrence);
    // Where that can't be told, a reminder from before a restart counts as
    // posted, and one that failed just now as not: Discord drops a repeat of it.
    if (posted ?? claimed.mayBePosted === "unknown") return true;
  }
  const players = await getCampaignCast(campaignId);
  claimed.mayBePosted = "sent";
  await sendReminder(channel, reminder, occurrence, players);
  return true;
}

// Whether the campaign still plays at `occurrence`, and it was claimed.
function isStillFor(reminder: CampaignReminder, occurrence: Date): boolean {
  const { schedule, nextSessionAt, recapSessionAt } = reminder;
  if (!schedule || recapSessionAt?.getTime() !== occurrence.getTime()) return false;
  const before = new Date(occurrence.getTime() - 1);
  return (
    nextSessionAfter(schedule, before).getTime() === occurrence.getTime() &&
    nextSessionAfter(schedule, occurrence).getTime() === nextSessionAt?.getTime()
  );
}

const HISTORY_LIMIT = 100;

function firstLine(reminder: CampaignReminder, occurrence: Date): string {
  const timestamp = Math.floor(occurrence.getTime() / 1000);
  return `⏰ The next **${reminder.campaignName}** session starts <t:${timestamp}:R>.`;
}

// Whether the channel's latest messages hold the reminder. Null when they don't
// tell: Discord lists none to a bot that may not read them, and in a busy
// channel they may not go back far enough.
async function findReminder(
  channel: SendableChannels,
  reminder: CampaignReminder,
  occurrence: Date,
): Promise<boolean | null> {
  let messages;
  try {
    messages = [...(await channel.messages.fetch({ limit: HISTORY_LIMIT })).values()];
  } catch (error) {
    if (isRefusedByDiscord(error)) return null;
    throw error;
  }
  const line = firstLine(reminder, occurrence);
  const botId = channel.client.user.id;
  if (messages.some(({ author, content }) => author.id === botId && content.startsWith(line))) {
    return true;
  }
  const oldest = Math.min(...messages.map((message) => message.createdTimestamp));
  const missesSome =
    messages.length >= HISTORY_LIMIT && oldest > occurrence.getTime() - REMINDER_LEAD_MS;
  return messages.length === 0 || missesSome ? null : false;
}

async function sendReminder(
  channel: SendableChannels,
  reminder: CampaignReminder,
  occurrence: Date,
  players: { userId: string }[],
): Promise<void> {
  const { recapUserId } = reminder;
  const playerIds = players.map((p) => p.userId).filter((id) => id !== recapUserId);
  const lines = [firstLine(reminder, occurrence)];
  if (recapUserId) {
    lines.push(`📜 Recap duty: <@${recapUserId}>. Can't make it? Run \`/skip-recapper\`.`);
  }
  if (playerIds.length > 0) lines.push(playerIds.map((id) => `<@${id}>`).join(" "));

  await channel.send({
    content: lines.join("\n"),
    // Discord takes a message with the same nonce only once within a few
    // minutes, also from two bots at once.
    nonce: `${Math.floor(occurrence.getTime() / 1000)}-${reminder.campaignId.slice(0, 8)}`,
    enforceNonce: true,
    allowedMentions: { users: recapUserId ? [recapUserId, ...playerIds] : playerIds },
  });
}
