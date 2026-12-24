export interface LinkedCampaign {
  id: string;
  name: string;
  // Its DM's username, if it has one.
  dm: string | null;
  createdAt: Date;
}

// Discord's limit for a suggestion.
const MAX_LENGTH = 100;

// The same for two names that people would take for the same one. Characters
// nobody can see, like a zero-width space, don't count.
export function comparableName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const TIME = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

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
// its name, and for one that occurs twice also whose it is, since which day if
// that is the same too, and the time if they are from the same day. Only the name is ever shortened.
export function campaignNames(campaigns: readonly LinkedCampaign[]): Map<string, string> {
  const nameOf = new Map(campaigns.map(({ id, name }) => [id, comparableName(name)]));
  return new Map(
    campaigns.map((campaign) => {
      const twins = campaigns.filter(({ id }) => nameOf.get(id) === nameOf.get(campaign.id));
      const details: string[] = [];
      if (twins.length > 1) {
        if (campaign.dm) details.push(`DM: ${campaign.dm}`);
        const sameDm = twins.filter(({ dm }) => dm === campaign.dm);
        if (sameDm.length > 1) {
          const day = DATE.format(campaign.createdAt);
          const sameDay = sameDm.filter(({ createdAt }) => DATE.format(createdAt) === day);
          const time = sameDay.length > 1 ? `, ${TIME.format(campaign.createdAt)} UTC` : "";
          details.push(`since ${day}${time}`);
        }
      }
      const suffix = details.length ? ` (${details.join(", ")})` : "";
      return [campaign.id, shorten(campaign.name, MAX_LENGTH - suffix.length) + suffix];
    }),
  );
}
