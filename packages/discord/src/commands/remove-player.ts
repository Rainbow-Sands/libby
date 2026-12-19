import {
  InteractionContextType,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import {
  canManageCampaign,
  getCampaignCast,
  getCampaignMeta,
  isAdmin,
  removeCampaignMember,
} from "@rainbot/db";
import { campaignAutocomplete, isCampaignId } from "./autocomplete.ts";
import { requireDmOfCampaign } from "./guard.ts";
import { privately } from "./replies.ts";

// Suggests the players of the campaign picked in the `campaign` option, only to
// someone who may manage it (its DM or a site admin). The value is the player's Discord user id.
async function playerChoices(
  interaction: AutocompleteInteraction,
): Promise<{ name: string; value: string }[]> {
  const campaignId = interaction.options.getString("campaign");
  if (!interaction.guildId || !campaignId || !isCampaignId(campaignId)) return [];
  const [meta, admin, cast] = await Promise.all([
    getCampaignMeta(campaignId),
    isAdmin(interaction.user.id),
    getCampaignCast(campaignId),
  ]);
  if (
    meta?.guildId !== interaction.guildId ||
    !canManageCampaign(meta, { id: interaction.user.id, isAdmin: admin })
  ) {
    return [];
  }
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

    const meta = await requireDmOfCampaign(interaction, campaignId, "remove players");
    if (!meta) return;

    let removed: boolean;
    try {
      removed = await removeCampaignMember(campaignId, playerId);
    } catch (err) {
      console.error("[remove-player] failed to remove player:", err);
      await interaction.reply(
        privately(
          "Libby couldn't remove the player and is looking into it. Try `/remove-player` again in a moment.",
        ),
      );
      return;
    }

    if (!removed) {
      await interaction.reply(privately("That user isn't a player in this campaign."));
      return;
    }

    await interaction.reply(privately(`Removed <@${playerId}> from the campaign.`));
  },
};
