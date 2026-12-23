import { escapeMarkdown, type Client } from "discord.js";
import { getCampaignMeta, getProcessingRun, type RecoverableSession } from "@rainbot/db";
import { getActiveSession } from "./recording.ts";

export function notResumedMessage(campaignName: string | null, unsure = false): string {
  if (unsure) {
    const recording = campaignName ? `recording **${campaignName}**` : "recording";
    return `⚠️ Libby restarted and isn't ${recording} any more. Nothing has been recorded since the restart. Use \`/start\` to record again.`;
  }
  const what = campaignName
    ? `couldn't get back to recording **${campaignName}**, so that recording has ended`
    : "couldn't get back to this recording, so it has ended";
  return `⚠️ Libby restarted and ${what}. Nothing has been recorded since the restart. Use \`/start\` to record again.`;
}

// Said while only people nobody knows are in the channel, but a clip on disk
// can't tell yet whose it is.
export function unsureMessage(campaignName: string): string {
  return `⚠️ Libby restarted and can't tell yet whether anyone in the voice channel was part of the session for **${escapeMarkdown(campaignName)}**. Nothing is being recorded until she knows. If the DM or a player joins, she'll record again right away.`;
}

export function notStartedMessage(campaignName: string | null): string {
  const what = campaignName ? ` **${escapeMarkdown(campaignName)}**` : "";
  return `⚠️ Libby restarted before she began recording${what}. Nothing was recorded. Use \`/start\` to record.`;
}

// Tells people who are still playing that a restart ended their recording, in
// the channel /start was run in. `unsure`: someone may have stopped it before
// that. Never rejects.
export async function postNotResumed(
  bot: Client,
  guildId: string,
  session: RecoverableSession,
  unsure: boolean,
  // For one that recorded nobody before the restart: the channel /start was run
  // in. Its row is gone by now.
  neverStartedIn?: string | null,
): Promise<void> {
  // One that was closing had been stopped before the restart.
  if (session.status !== "recording" || getActiveSession(guildId)) return;
  const voice = bot.guilds.cache.get(guildId)?.channels.cache.get(session.channelId);
  if (!voice?.isVoiceBased()) return;
  if (![...voice.members.values()].some((member) => !member.user.bot)) return;
  try {
    const [run, campaign] = await Promise.all([
      neverStartedIn === undefined
        ? getProcessingRun(session.runId)
        : { notificationChannelId: neverStartedIn },
      getCampaignMeta(session.campaignId).catch(() => null),
    ]);
    if (!run?.notificationChannelId) return;
    const channel = await bot.channels.fetch(run.notificationChannelId);
    if (!channel?.isSendable()) return;
    await channel.send({
      content:
        neverStartedIn === undefined
          ? notResumedMessage(campaign?.name ?? null, unsure)
          : notStartedMessage(campaign?.name ?? null),
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error(`[recovery] could not say that session ${session.id} has ended:`, error);
  }
}
