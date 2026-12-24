import type { AutocompleteInteraction } from "discord.js";
import { getCampaignsForGuild } from "@rainbot/db";
import { campaignNames, comparableName } from "./campaign-names.ts";

// The value of the hint choice autocomplete offers when there is no campaign
// to pick. Handlers answer it with `NO_CAMPAIGN_REPLY` instead of looking it up.
export const NO_CAMPAIGN_VALUE = "no-linked-campaign";

export const NO_CAMPAIGN_REPLY =
  "Pick a campaign linked to this server. To link one, run `/link-campaign`.";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Whether a campaign option value can be a campaign id. Discord lets a user
// send whatever they typed instead of picking a suggestion, and looking up a
// value that isn't a UUID fails in Postgres.
export function isCampaignId(value: string): boolean {
  return UUID.test(value);
}

// Shared autocomplete for the `campaign` option used by /start, /add-player,
// /remove-player, /reminder and /skip-recapper: matches the guild's campaigns
// against what the user has typed. When nothing matches it offers a single
// hint choice pointing at /link-campaign rather than an empty list.
export async function campaignAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  if (!interaction.guildId) {
    await interaction.respond([]);
    return;
  }
  const typed = comparableName(interaction.options.getFocused());
  const campaigns = await getCampaignsForGuild(interaction.guildId);
  const matches = campaigns.filter((c) => comparableName(c.name).includes(typed)).slice(0, 25);
  if (matches.length === 0) {
    await interaction.respond([
      {
        name:
          campaigns.length === 0
            ? "No linked campaigns — run /link-campaign"
            : "No linked campaign matches — run /link-campaign to link another",
        value: NO_CAMPAIGN_VALUE,
      },
    ]);
    return;
  }
  // Told apart from all of the server's, not only from those that match.
  const names = campaignNames(campaigns);
  await interaction.respond(matches.map((c) => ({ name: names.get(c.id)!, value: c.id })));
}
