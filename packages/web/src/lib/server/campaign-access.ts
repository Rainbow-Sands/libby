import { error } from "@sveltejs/kit";
import { canManageCampaign, getCampaignAccess, getCampaignMeta } from "@rainbot/db";

// Only the campaign's DM or a site admin manages a campaign: its details,
// members, invite link, and schedule. The rule is canManageCampaign, which the
// Discord bot's DM commands check too.
export async function requireCampaignManager(campaignId: string, userId: string): Promise<void> {
  const [meta, access] = await Promise.all([
    getCampaignMeta(campaignId),
    getCampaignAccess(campaignId, userId),
  ]);
  if (!meta) throw error(404, "Campaign not found.");
  if (!canManageCampaign(meta, { id: userId, isAdmin: access.isAdmin })) {
    throw error(403, "Libby only lets the campaign's DM manage it.");
  }
}

// Campaign and character names are free text with the same limits the
// database enforces.
export function cleanName(value: FormDataEntryValue | null, maxLength: number): string | null {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  return name && name.length <= maxLength ? name : null;
}
