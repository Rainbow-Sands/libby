import { escapeMarkdown } from "discord.js";
import { NO_CAMPAIGN_VALUE } from "./autocomplete.ts";
import { campaignNames, comparableName, type LinkedCampaign } from "./campaign-names.ts";

export type PickedCampaign = { campaign: LinkedCampaign } | { reply: string };

export const NOTHING_LINKED_REPLY =
  "No campaign is linked to this server yet. A DM can link theirs with `/link-campaign`, and then Libby can record it.";

// Discord takes 2000 characters.
const MAX_LISTED = 1_500;

// The same campaigns, by the same names, as the suggestions show.
function listNames(campaigns: readonly LinkedCampaign[]): string {
  const names = [...campaignNames(campaigns).values()];
  let list = "";
  for (const [index, name] of names.entries()) {
    const line = `- ${escapeMarkdown(name, { heading: true }).replaceAll("[", "\\[")}\n`;
    if (list.length + line.length > MAX_LISTED) return `${list}and ${names.length - index} more`;
    list += line;
  }
  return list.trimEnd();
}

// The campaign /start is to record, of those linked to the server (sorted by
// name). asked is what its option holds: the id of a picked suggestion, a name
// someone typed, or null. Only a whole name counts, whatever its case and
// spacing: a session filed under the wrong campaign is worse than a question.
export function pickCampaign(
  campaigns: readonly LinkedCampaign[],
  asked: string | null,
): PickedCampaign {
  if (!campaigns.length) return { reply: NOTHING_LINKED_REPLY };
  const again = () => `Run \`/start\` again and pick one of these:\n${listNames(campaigns)}`;
  if (asked === null) {
    if (campaigns.length === 1) return { campaign: campaigns[0]! };
    return { reply: `This server has more than one campaign. ${again()}` };
  }

  const picked = campaigns.find(({ id }) => id === asked);
  if (picked) return { campaign: picked };
  // A campaign whose name nobody can see is no match for an empty text.
  const named =
    asked === NO_CAMPAIGN_VALUE || !comparableName(asked)
      ? []
      : campaigns.filter(({ name }) => comparableName(name) === comparableName(asked));
  if (named.length === 1) return { campaign: named[0]! };
  if (named.length) {
    return {
      reply:
        "More than one campaign in this server has that name. Run `/start` again and pick one from the suggestions instead of typing it.",
    };
  }
  return { reply: `Libby can't find that campaign in this server. ${again()}` };
}
