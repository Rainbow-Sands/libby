import { error, json } from "@sveltejs/kit";
import { getCampaignAccess, getCampaignDetail } from "@rainbot/db";
import type { RequestHandler } from "./$types";

// Who can be chosen as a speaker now. The upload page may have been open for a
// while, so it asks before it sends hours of recordings.
export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.user) throw error(401, "Please log in to upload a session.");
  const [access, campaign] = await Promise.all([
    getCampaignAccess(params.id, locals.user.id),
    getCampaignDetail(params.id),
  ]);
  if (!access.isMember) throw error(403, "You are not a member of this campaign.");
  if (!campaign) throw error(404, "Campaign not found.");
  return json({ members: campaign.members });
};
