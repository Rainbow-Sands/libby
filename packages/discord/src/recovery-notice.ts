import type { Client } from "discord.js";
import { getCampaignMeta, getProcessingRun, type RecoverableSession } from "@rainbot/db";
import { getActiveSession } from "./recording.ts";

export function notResumedMessage(campaignName: string | null): string {
  const what = campaignName
    ? `couldn't get back to recording **${campaignName}**, so that recording has ended`
    : "couldn't get back to this recording, so it has ended";
  return `⚠️ Libby restarted and ${what}. Nothing has been recorded since the restart. Use \`/start\` to record again.`;
}

// Tells people who are still playing that a restart ended their recording, in
// the channel /start was run in. Never rejects.
export async function postNotResumed(
  bot: Client,
  guildId: string,
  session: RecoverableSession,
): Promise<void> {
  // One that was closing had been stopped before the restart.
  if (session.status !== "recording" || getActiveSession(guildId)) return;
  const voice = bot.guilds.cache.get(guildId)?.channels.cache.get(session.channelId);
  if (!voice?.isVoiceBased()) return;
  if (![...voice.members.values()].some((member) => !member.user.bot)) return;
  try {
    const [run, campaign] = await Promise.all([
      getProcessingRun(session.runId),
      getCampaignMeta(session.campaignId).catch(() => null),
    ]);
    if (!run?.notificationChannelId) return;
    const channel = await bot.channels.fetch(run.notificationChannelId);
    if (!channel?.isSendable()) return;
    await channel.send({
      content: notResumedMessage(campaign?.name ?? null),
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error(`[recovery] could not say that session ${session.id} has ended:`, error);
  }
}
