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
import { announce, privately } from "./replies.ts";

// Whom the last /skip-recapper of a campaign meant to skip, until someone has
// been told that it worked. It may have, with only its answer lost, and then
// running it again must not skip the next person too, whoever runs it: nobody
// knows yet that they are on duty.
const untold = new Map<string, RecapAssignment>();

async function skipCurrentRecapper(campaignId: string) {
  const reminder = await getCampaignReminder(campaignId);
  let meant = untold.get(campaignId);
  if (meant?.recapSessionAt.getTime() !== reminder?.recapSessionAt?.getTime()) {
    meant = undefined;
  }
  if (!meant && reminder?.recapUserId && reminder.recapSessionAt) {
    meant = { recapUserId: reminder.recapUserId, recapSessionAt: reminder.recapSessionAt };
  }
  if (meant) untold.set(campaignId, meant);
  const result = await skipCampaignRecapper(campaignId, new Date(), meant);
  if (result.status !== "changed") return result;
  // Changed since it was read just now. Running the command again reads it anew.
  untold.delete(campaignId);
  throw new Error("The recapper changed meanwhile");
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

    // Before any database work, which can take longer than Discord waits for an
    // answer. Private, so that the refusals below are; a skip is announced.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let campaignId = interaction.options.getString("campaign");
    if (!campaignId) {
      const reminders = await getCampaignRemindersForChannel(interaction.channelId);
      if (reminders.length !== 1) {
        await interaction.editReply(
          reminders.length === 0
            ? "No campaign posts reminders in this channel. Pick the campaign to skip."
            : "Several campaigns post reminders in this channel. Pick the campaign to skip.",
        );
        return;
      }
      campaignId = reminders[0].campaignId;
    }

    if (campaignId === NO_CAMPAIGN_VALUE) {
      await interaction.editReply(NO_CAMPAIGN_REPLY);
      return;
    }
    const meta = isCampaignId(campaignId) ? await getCampaignMeta(campaignId) : null;
    if (!meta || meta.guildId !== interaction.guildId) {
      await interaction.editReply("That campaign does not exist in this server.");
      return;
    }
    const access = await getCampaignAccess(campaignId, interaction.user.id);
    if (!access.isMember) {
      await interaction.editReply("Only members of the campaign can skip its recapper.");
      return;
    }

    let result;
    try {
      result = await skipCurrentRecapper(campaignId);
    } catch (err) {
      console.error("[skip-recapper] failed to skip recapper:", err);
      await interaction.editReply(
        "Libby couldn't confirm that the recapper was skipped and is looking into it. Try `/skip-recapper` again in a moment.",
      );
      return;
    }

    if (result.status === "no-recapper") {
      await interaction.editReply(
        "Nobody is on recap duty yet. A recapper is picked when the session reminder goes out.",
      );
      return;
    }

    if (result.status === "session-over") {
      await interaction.editReply(
        "The last session is over, so there is no recap duty to skip. " +
          "The next recapper is picked when the next session reminder goes out.",
      );
      return;
    }

    const skipped = `<@${result.skippedUserId}>`;
    const { recapUserId } = result;
    await announce(interaction, {
      content: recapUserId
        ? `Skipped ${skipped} for this session's recap. <@${recapUserId}> is on recap duty. ` +
          `${skipped} is first in line next session.`
        : `Skipped ${skipped}. Nobody else in the rotation is left to recap this session.`,
      allowedMentions: { parse: [], users: recapUserId ? [recapUserId] : [] },
    });
    // Whoever ran it has read it, even where the channel didn't take it.
    untold.delete(campaignId);
  },
};
