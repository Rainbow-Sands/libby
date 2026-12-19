import type { ChatInputCommandInteraction } from "discord.js";
import { getCampaignMeta } from "@rainbot/db";
import { NO_CAMPAIGN_REPLY, NO_CAMPAIGN_VALUE, isCampaignId } from "./autocomplete.ts";
import { privately } from "./replies.ts";

// Validates that the interaction targets a campaign in this guild that the
// caller is the DM of. On failure it replies privately with the reason and
// returns null; on success it returns the campaign metadata. These commands are
// visible to every member, so this check is what keeps them DM-only. `action`
// finishes the refusal: "Only the DM of <campaign> can <action>."
export async function requireDmOfCampaign(
  interaction: ChatInputCommandInteraction,
  campaignId: string,
  action: string,
): Promise<{ guildId: string | null; name: string; dmId: string | null } | null> {
  if (campaignId === NO_CAMPAIGN_VALUE) {
    await interaction.reply(privately(NO_CAMPAIGN_REPLY));
    return null;
  }
  const meta = isCampaignId(campaignId) ? await getCampaignMeta(campaignId) : null;
  if (!meta || meta.guildId !== interaction.guildId) {
    await interaction.reply(privately("That campaign does not exist in this server."));
    return null;
  }
  if (meta.dmId !== interaction.user.id) {
    await interaction.reply(privately(`Only the DM of **${meta.name}** can ${action}.`));
    return null;
  }
  return meta;
}
