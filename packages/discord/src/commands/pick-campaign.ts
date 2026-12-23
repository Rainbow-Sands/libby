import { NO_CAMPAIGN_VALUE } from "./autocomplete.ts";

interface Campaign {
  id: string;
  name: string;
}

export type PickedCampaign = { campaign: Campaign } | { reply: string };

export const NOTHING_LINKED_REPLY =
  "No campaign is linked to this server yet. Its DM can link it with `/link-campaign`, and then Libby can record it.";

// Discord takes 2000 characters.
const MAX_LISTED = 1_500;

function listNames(campaigns: readonly Campaign[]): string {
  const lines: string[] = [];
  let length = 0;
  for (const { name } of campaigns) {
    length += name.length + 3;
    if (length > MAX_LISTED) return [...lines, "- …"].join("\n");
    lines.push(`- ${name}`);
  }
  return lines.join("\n");
}

const comparable = (name: string) =>
  name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

// The campaign /start is to record, of those linked to the server (sorted by
// name). asked is what its option holds: the id of a picked suggestion, a name
// someone typed, or null. Only a whole name counts, whatever its case and
// spacing: a session filed under the wrong campaign is worse than a question.
export function pickCampaign(campaigns: readonly Campaign[], asked: string | null): PickedCampaign {
  if (!campaigns.length) return { reply: NOTHING_LINKED_REPLY };
  const again = () => `Run \`/start\` again and pick one of these:\n${listNames(campaigns)}`;
  if (asked === null) {
    if (campaigns.length === 1) return { campaign: campaigns[0]! };
    return { reply: `This server has more than one campaign. ${again()}` };
  }

  const picked = campaigns.find(({ id }) => id === asked);
  if (picked) return { campaign: picked };
  const named =
    asked === NO_CAMPAIGN_VALUE
      ? []
      : campaigns.filter(({ name }) => comparable(name) === comparable(asked));
  if (named.length === 1) return { campaign: named[0]! };
  if (named.length) {
    return {
      reply:
        "More than one campaign in this server has that name. Run `/start` again and pick one from the suggestions instead of typing it.",
    };
  }
  return { reply: `Libby can't find that campaign in this server. ${again()}` };
}
