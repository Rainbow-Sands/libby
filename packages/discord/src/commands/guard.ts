import type { ChatInputCommandInteraction } from "discord.js";
import { canManageCampaign, getCampaignMeta, isAdmin } from "@rainbot/db";
import { NO_CAMPAIGN_REPLY, NO_CAMPAIGN_VALUE, isCampaignId } from "./autocomplete.ts";
import { privately } from "./replies.ts";

// Validates that the interaction targets a campaign in this guild that the
// caller may manage: its DM or a site admin, by canManageCampaign, the same
// rule the web app checks. Discord server permissions play no part. On failure
// it replies privately with the reason and returns null; on success it returns
// the campaign metadata. These commands are visible to every member, so this
// check is what keeps them DM-only. `action` finishes the refusal:
// "Libby only lets the DM of <campaign> <action>."
export async function requireDmOfCampaign(
  interaction: ChatInputCommandInteraction,
  campaignId: string,
  action: string,
): Promise<{ guildId: string | null; name: string; dmId: string | null } | null> {
  if (campaignId === NO_CAMPAIGN_VALUE) {
    await interaction.reply(privately(NO_CAMPAIGN_REPLY));
    return null;
  }
  const [meta, admin] = isCampaignId(campaignId)
    ? await Promise.all([getCampaignMeta(campaignId), isAdmin(interaction.user.id)])
    : [null, false];
  if (!meta || meta.guildId !== interaction.guildId) {
    await interaction.reply(privately("That campaign does not exist in this server."));
    return null;
  }
  if (!canManageCampaign(meta, { id: interaction.user.id, isAdmin: admin })) {
    await interaction.reply(privately(`Libby only lets the DM of **${meta.name}** ${action}.`));
    return null;
  }
  return meta;
}
