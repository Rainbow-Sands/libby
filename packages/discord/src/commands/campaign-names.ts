export interface LinkedCampaign {
  id: string;
  name: string;
  // Its DM's username, if it has one.
  dm: string | null;
  createdAt: Date;
}

// Discord's limit for a suggestion.
const MAX_LENGTH = 100;

// The same for two names that people would take for the same one.
export function comparableName(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function shorten(name: string, max: number): string {
  if (name.length <= max) return name;
  let short = "";
  // By character, so that none is cut in half.
  for (const character of name) {
    if (short.length + character.length > max - 1) break;
    short += character;
  }
  return `${short}…`;
}

// What Libby calls each of a server's campaigns when people have to choose:
// its name, and for one that occurs twice also whose it is, and since when if
// that is the same too. Only the name is ever shortened.
export function campaignNames(campaigns: readonly LinkedCampaign[]): Map<string, string> {
  const nameOf = new Map(campaigns.map(({ id, name }) => [id, comparableName(name)]));
  return new Map(
    campaigns.map((campaign) => {
      const twins = campaigns.filter(({ id }) => nameOf.get(id) === nameOf.get(campaign.id));
      const details: string[] = [];
      if (twins.length > 1) {
        if (campaign.dm) details.push(`DM: ${campaign.dm}`);
        if (twins.filter(({ dm }) => dm === campaign.dm).length > 1) {
          const since = campaign.createdAt.toLocaleDateString("en-US", {
            dateStyle: "medium",
            timeZone: "UTC",
          });
          details.push(`since ${since}`);
        }
      }
      const suffix = details.length ? ` (${details.join(", ")})` : "";
      return [campaign.id, shorten(campaign.name, MAX_LENGTH - suffix.length) + suffix];
    }),
  );
}
