import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from "discord.js";
import {
  getCampaignAccess,
  getCampaignMeta,
  getCampaignReminder,
  getCampaignRemindersForChannel,
  type RecapAssignment,
  skipCampaignRecapper,
} from "@rainbot/db";
import {
  NO_CAMPAIGN_REPLY,
  NO_CAMPAIGN_VALUE,
  campaignAutocomplete,
  isCampaignId,
} from "./autocomplete.ts";
import { privately } from "./replies.ts";

// Whom a /skip-recapper that failed meant to skip, by campaign. It may have
// worked with only its answer lost: trying again must not skip the next person
// too. Kept for a while only, since a later command means whoever is on duty.
const triedToSkip = new Map<string, { assignment: RecapAssignment; at: number }>();
const TRY_AGAIN_MS = 10 * 60_000;

async function skipCurrentRecapper(campaignId: string) {
  const tried = triedToSkip.get(campaignId);
  let assignment = tried && Date.now() - tried.at < TRY_AGAIN_MS ? tried.assignment : undefined;
  if (!assignment) {
    const reminder = await getCampaignReminder(campaignId);
    if (reminder?.recapUserId && reminder.recapSessionAt) {
      const { recapUserId, recapSessionAt } = reminder;
      assignment = { recapUserId, recapSessionAt };
    }
  }
  if (assignment) triedToSkip.set(campaignId, { assignment, at: Date.now() });
  const result = await skipCampaignRecapper(campaignId, new Date(), assignment);
  triedToSkip.delete(campaignId);
  return result;
}

export const skipRecapper = {
  data: new SlashCommandBuilder()
    .setName("skip-recapper")
    .setDescription("Skip this session's recapper; whoever recapped least recently takes over")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) =>
      option
        .setName("campaign")
        .setDescription("Which campaign (defaults to the one reminding this channel)")
        .setAutocomplete(true),
    ),
  autocomplete: campaignAutocomplete,
  handler: async (interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }

    let campaignId = interaction.options.getString("campaign");
    if (!campaignId) {
      const reminders = await getCampaignRemindersForChannel(interaction.channelId);
      if (reminders.length !== 1) {
        await interaction.reply({
          content:
            reminders.length === 0
              ? "No campaign posts reminders in this channel. Pick the campaign to skip."
              : "Several campaigns post reminders in this channel. Pick the campaign to skip.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      campaignId = reminders[0].campaignId;
    }

    if (campaignId === NO_CAMPAIGN_VALUE) {
      await interaction.reply(privately(NO_CAMPAIGN_REPLY));
      return;
    }
    const meta = isCampaignId(campaignId) ? await getCampaignMeta(campaignId) : null;
    if (!meta || meta.guildId !== interaction.guildId) {
      await interaction.reply(privately("That campaign does not exist in this server."));
      return;
    }
    const access = await getCampaignAccess(campaignId, interaction.user.id);
    if (!access.isMember) {
      await interaction.reply({
        content: "Only members of the campaign can skip its recapper.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    let result;
    try {
      result = await skipCurrentRecapper(campaignId);
    } catch (err) {
      console.error("[skip-recapper] failed to skip recapper:", err);
      await interaction.reply(
        privately(
          "Libby couldn't skip the recapper and is looking into it. Try `/skip-recapper` again in a moment.",
        ),
      );
      return;
    }

    if (result.status === "no-recapper") {
      await interaction.reply({
        content:
          "Nobody is on recap duty yet. A recapper is picked when the session reminder goes out.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (result.status === "session-over") {
      await interaction.reply(
        privately(
          "The last session is over, so there is no recap duty to skip. " +
            "The next recapper is picked when the next session reminder goes out.",
        ),
      );
      return;
    }

    const skipped = `<@${result.skippedUserId}>`;
    if (!result.recapUserId) {
      await interaction.reply({
        content: `Skipped ${skipped}. Nobody else in the rotation is left to recap this session.`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    await interaction.reply({
      content:
        `Skipped ${skipped} for this session's recap. <@${result.recapUserId}> is on recap duty. ` +
        `${skipped} is first in line next session.`,
      allowedMentions: { users: [result.recapUserId] },
    });
  },
};
