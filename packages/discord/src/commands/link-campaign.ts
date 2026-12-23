import {
  InteractionContextType,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import { getCampaignCreation, getUnlinkedCampaignsForDm, linkCampaignToGuild } from "@rainbot/db";
import { ADMIN_DISCORD_IDS } from "../env.ts";
import { NO_CAMPAIGN_VALUE } from "./autocomplete.ts";
import { runYourOwnHint, runYourOwnReply } from "./dm-access.ts";
import { privately } from "./replies.ts";

// Campaigns are created in the web app. This attaches one to the server it is
// run in, so /start, /reminder and the player commands can find it.
export const linkCampaign = {
  data: new SlashCommandBuilder()
    .setName("link-campaign")
    .setDescription("Link a campaign you run in the Libby web app to this server")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) =>
      option
        .setName("campaign")
        .setDescription("Which of your campaigns to link")
        .setRequired(true)
        .setAutocomplete(true),
    ),
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused().toLowerCase();
    const campaigns = await getUnlinkedCampaignsForDm(interaction.user.id);
    const matches = campaigns.filter((c) => c.name.toLowerCase().includes(focused)).slice(0, 25);
    if (matches.length === 0) {
      // Selecting the hint runs the command, which explains how to run a game.
      let name = "None of your unlinked campaigns match";
      if (campaigns.length === 0) {
        const creation = await getCampaignCreation(interaction.user.id, ADMIN_DISCORD_IDS);
        name = `No campaigns waiting to be linked — ${runYourOwnHint(creation)}`;
      }
      await interaction.respond([{ name, value: NO_CAMPAIGN_VALUE }]);
      return;
    }
    await interaction.respond(matches.map((c) => ({ name: c.name, value: c.id })));
  },
  handler: async (interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId || !interaction.guild) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }

    const campaignId = interaction.options.getString("campaign", true);
    const linkable = await getUnlinkedCampaignsForDm(interaction.user.id);
    const campaign = linkable.find((c) => c.id === campaignId);
    if (!campaign) {
      // Only a campaign's DM may link it, so a player who runs this has nothing
      // to pick. Autocomplete only offers the caller's own unlinked campaigns.
      let content =
        "You can only link a campaign you run that isn't linked yet. Pick one from the list.";
      if (linkable.length === 0) {
        const creation = await getCampaignCreation(interaction.user.id, ADMIN_DISCORD_IDS);
        content =
          "Only a campaign's DM can link it, and you have no campaigns waiting to be linked. " +
          runYourOwnReply(creation);
      }
      await interaction.reply(privately(content));
      return;
    }

    let result;
    try {
      result = await linkCampaignToGuild(campaignId, interaction.user.id, {
        id: interaction.guildId,
        name: interaction.guild.name,
      });
    } catch (err) {
      console.error("[link-campaign] failed to link campaign:", err);
      await interaction.reply(
        privately(
          "Libby couldn't link the campaign and is looking into it. Try `/link-campaign` again in a moment.",
        ),
      );
      return;
    }

    if (result !== "linked") {
      await interaction.reply(
        privately(
          result === "already-linked"
            ? "That campaign is already linked to a server."
            : "Only the campaign's DM can link it to a server.",
        ),
      );
      return;
    }

    await interaction.reply(
      privately(
        `Linked **${campaign.name}** to this server. ` +
          "Use `/start` to record a session and `/reminder` to post session reminders here.",
      ),
    );
  },
};
