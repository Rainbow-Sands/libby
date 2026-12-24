import type { Client, SendableChannels } from "discord.js";
import {
  claimCampaignReminder,
  getCampaignCast,
  getCampaignReminder,
  getCampaignRemindersForChannel,
  getUnpostedCampaignReminders,
  getDueCampaignReminders,
  nextSessionAfter,
  REMINDER_LEAD_MS,
  setCampaignReminderPosted,
  type CampaignReminder,
  type DueCampaignReminder,
} from "@rainbot/db";
import { isRefusedByDiscord } from "./post-retry.ts";

const POLL_INTERVAL_MS = 60_000;

// A reminder that was claimed, or perhaps claimed (the answer may be lost), and
// isn't known to be posted.
interface Unposted {
  occurrence: Date;
  // Discord may have it: "sent" by a try whose answer was lost, or, after a
  // restart, "unknown", since the bot may have stopped before it was stored.
  mayBePosted?: "sent" | "unknown";
  // It is posted, and only storing that failed.
  posted?: true;
}

// Polls Postgres for sessions starting within the reminder lead time and posts
// one reminder per occurrence. The schedule lives in the database, so reminders
// survive restarts; occurrences that passed while the bot was down are skipped.
export function startReminderScheduler(bot: Client): void {
  const poll = createReminderPoll(bot);
  const run = () =>
    poll().catch((error: unknown) => console.error("[reminders] poll failed:", error));
  setInterval(run, POLL_INTERVAL_MS);
  void run();
}

// The clock is read again before each step, since any of them can take minutes.
export function createReminderPoll(bot: Client, clock = () => new Date()): () => Promise<void> {
  // By campaign. Each poll tries these again, until their session starts.
  const unposted = new Map<string, Unposted>();
  // Campaigns an earlier poll is still at. The others don't wait for them.
  const busy = new Set<string>();
  let recalled = false;
  let reading = false;

  async function each(campaignId: string, work: () => Promise<void>): Promise<void> {
    if (busy.has(campaignId)) return;
    busy.add(campaignId);
    try {
      await work();
    } catch (error) {
      console.error(`[reminders] could not post reminder for ${campaignId}, trying again:`, error);
    } finally {
      busy.delete(campaignId);
    }
  }

  async function postAgain(campaignId: string): Promise<void> {
    const claimed = unposted.get(campaignId);
    if (claimed && (await postClaimed(bot, campaignId, claimed, clock))) {
      unposted.delete(campaignId);
    }
  }

  async function claimAndPost({ campaignId, schedule, nextSessionAt }: DueCampaignReminder) {
    const occurrence = nextSessionAt;
    const now = clock();
    const next = nextSessionAfter(schedule, occurrence > now ? occurrence : now);
    // Claim before sending, so that of several bots one posts it. Claiming
    // also assigns recap duty, unless the session started while the bot was down.
    const started = occurrence <= now;
    // The claim of an earlier poll may have come through after all.
    const triedBefore = unposted.get(campaignId)?.occurrence.getTime() === occurrence.getTime();
    if (!started) unposted.set(campaignId, { occurrence });
    const claim = await claimCampaignReminder(campaignId, occurrence, next, !started);
    if (started) {
      if (claim.claimed) {
        console.warn(
          `[reminders] skipped reminder for campaign ${campaignId}: ` +
            `session at ${occurrence.toISOString()} already started`,
        );
      }
    } else if (claim.claimed || triedBefore) {
      await postAgain(campaignId);
    } else {
      unposted.delete(campaignId);
    }
  }

  return async () => {
    if (reading) return;
    reading = true;
    let due: DueCampaignReminder[];
    try {
      // Those claimed before a restart: it may have come before they were posted.
      if (!recalled) {
        for (const { campaignId, recapSessionAt } of await getUnpostedCampaignReminders(clock())) {
          if (!recapSessionAt) continue;
          unposted.set(campaignId, { occurrence: recapSessionAt, mayBePosted: "unknown" });
        }
        recalled = true;
      }
      due = await getDueCampaignReminders(new Date(clock().getTime() + REMINDER_LEAD_MS));
    } finally {
      reading = false;
    }
    const dueById = new Map(due.map((reminder) => [reminder.campaignId, reminder]));
    await Promise.all(
      [...new Set([...unposted.keys(), ...dueById.keys()])].map((campaignId) =>
        each(campaignId, async () => {
          await postAgain(campaignId);
          const reminder = dueById.get(campaignId);
          if (reminder) await claimAndPost(reminder);
        }),
      ),
    );
  };
}

// Posts a claimed reminder. Says whether that settled it, and throws to have it
// tried at the next poll. Reads it again, since minutes may have passed: the
// channel, the schedule and who is on recap duty may be others now.
async function postClaimed(
  bot: Client,
  campaignId: string,
  claimed: Unposted,
  clock: () => Date,
): Promise<boolean> {
  const { occurrence } = claimed;
  // Without this a restart has to look for it in the channel.
  const settle = async () => {
    claimed.posted = true;
    try {
      await setCampaignReminderPosted(campaignId, occurrence);
      return true;
    } catch (error) {
      console.error(`[reminders] could not store that ${campaignId}'s reminder is posted:`, error);
      return false;
    }
  };
  const tooLate = () => {
    if (occurrence > clock()) return false;
    console.warn(`[reminders] did not post reminder for ${campaignId}: its session has started`);
    return true;
  };
  if (claimed.posted) return occurrence <= clock() || settle();
  if (tooLate()) return true;

  const reminder = await getCampaignReminder(campaignId);
  // Its claim never reached the database: it is still due.
  if (reminder?.nextSessionAt?.getTime() === occurrence.getTime()) return false;
  if (!reminder || !isStillFor(reminder, occurrence)) {
    console.warn(`[reminders] did not post reminder for ${campaignId}: it no longer applies`);
    return true;
  }

  const channel = await bot.channels.fetch(reminder.channelId);
  if (!channel?.isSendable()) {
    throw new Error(`Channel ${reminder.channelId} is not available for messages`);
  }
  if (claimed.mayBePosted) {
    const found = await findReminder(channel, reminder, occurrence);
    if (found) return settle();
    // Where that can't be told, a reminder from before a restart counts as
    // posted, and one that failed just now as not: Discord drops a repeat of it.
    if (found === null && claimed.mayBePosted === "unknown") {
      console.warn(
        `[reminders] did not post reminder for ${campaignId}: it was claimed before a restart, ` +
          `and channel ${channel.id} doesn't show whether it was posted`,
      );
      return true;
    }
  }
  const players = await getCampaignCast(campaignId);
  if (tooLate()) return true;
  claimed.mayBePosted = "sent";
  await sendReminder(channel, reminder, occurrence, players);
  return settle();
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

const FIRST_LINE_START = "⏰ The next **";

function firstLineEnd(occurrence: Date): string {
  return `** session starts <t:${Math.floor(occurrence.getTime() / 1000)}:R>.`;
}

function firstLine(campaignName: string, occurrence: Date): string {
  return FIRST_LINE_START + campaignName + firstLineEnd(occurrence);
}

// Whether the channel's latest messages hold the reminder, told by its session's
// time: the campaign may have another name since. One that names another campaign
// with reminders in the channel is that one's. Null when they don't tell: Discord lists none to a bot that may not read them, and in a busy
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
  const botId = channel.client.user.id;
  const lines = messages
    .filter(({ author }) => author.id === botId)
    .map(({ content }) => content.split("\n", 1)[0] ?? "")
    .filter((line) => line.startsWith(FIRST_LINE_START) && line.endsWith(firstLineEnd(occurrence)));
  if (lines.includes(firstLine(reminder.campaignName, occurrence))) return true;
  if (lines.length > 0) {
    const others = (await getCampaignRemindersForChannel(reminder.channelId))
      .filter(({ campaignId }) => campaignId !== reminder.campaignId)
      .map(({ campaignName }) => firstLine(campaignName, occurrence));
    if (lines.some((line) => !others.includes(line))) return true;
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
  const lines = [firstLine(reminder.campaignName, occurrence)];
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
