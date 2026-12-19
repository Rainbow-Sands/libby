import {
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import { getCampaignCast, getCampaignMeta, removeCampaignMember } from "@rainbot/db";
import { campaignAutocomplete, isCampaignId } from "./autocomplete.ts";
import { requireDmOfCampaign } from "./guard.ts";
import { privately } from "./replies.ts";

// Suggests the players of the campaign picked in the `campaign` option, for its
// DM only. The value is the player's Discord user id.
async function playerChoices(
  interaction: AutocompleteInteraction,
): Promise<{ name: string; value: string }[]> {
  const campaignId = interaction.options.getString("campaign");
  if (!interaction.guildId || !campaignId || !isCampaignId(campaignId)) return [];
  const [meta, cast] = await Promise.all([
    getCampaignMeta(campaignId),
    getCampaignCast(campaignId),
  ]);
  if (meta?.guildId !== interaction.guildId || meta.dmId !== interaction.user.id) return [];
  const focused = interaction.options.getFocused().toLowerCase();
  return cast
    .filter(
      (member) =>
        member.username.toLowerCase().includes(focused) ||
        member.characterName.toLowerCase().includes(focused),
    )
    .slice(0, 25)
    .map((member) => ({
      name: `${member.characterName} (${member.username})`.slice(0, 100),
      value: member.userId,
    }));
}

export const removePlayer = {
  data: new SlashCommandBuilder()
    .setName("remove-player")
    .setDescription("Remove a player from a campaign")
    .setContexts(InteractionContextType.Guild)
    // Hidden from members without Manage Server; admins can change who sees it
    // under Server Settings → Integrations.
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((option) =>
      option
        .setName("campaign")
        .setDescription("Which campaign to remove the player from")
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addStringOption((option) =>
      option
        .setName("player")
        .setDescription("The player to remove")
        .setRequired(true)
        .setAutocomplete(true),
    ),
  autocomplete: async (interaction: AutocompleteInteraction) => {
    if (interaction.options.getFocused(true).name === "campaign") {
      await campaignAutocomplete(interaction);
      return;
    }
    await interaction.respond(await playerChoices(interaction));
  },
  handler: async (interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }

    const campaignId = interaction.options.getString("campaign", true);
    const player = interaction.options.getString("player", true);
    // A typed mention (<@123>) works as well as a picked suggestion.
    const playerId = /^<@!?(\d+)>$/.exec(player)?.[1] ?? player;

    const meta = await requireDmOfCampaign(interaction, campaignId);
    if (!meta) return;

    let removed: boolean;
    try {
      removed = await removeCampaignMember(campaignId, playerId);
    } catch (err) {
      console.error("[remove-player] failed to remove player:", err);
      await interaction.reply(privately("Failed to remove the player."));
      return;
    }

    if (!removed) {
      await interaction.reply(privately("That user isn't a player in this campaign."));
      return;
    }

    await interaction.reply(privately(`Removed <@${playerId}> from the campaign.`));
  },
};
