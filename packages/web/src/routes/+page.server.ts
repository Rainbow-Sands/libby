import { redirect } from "@sveltejs/kit";
import { getCampaignSessionStats, getCampaignsForUser, getDmAccount } from "@rainbot/db";
import { billing } from "$lib/server/billing";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const billingEnabled = !!billing;
  if (!locals.user) {
    return { campaigns: [], canCreate: false, hasDmAccess: false, billingEnabled, trial: null };
  }
  const [campaigns, stats, account] = await Promise.all([
    getCampaignsForUser(locals.user.id),
    getCampaignSessionStats(),
    getDmAccount(locals.user.id),
  ]);
  const hasDmAccess = account?.hasDmAccess ?? false;
  // The same rule as canCreateCampaigns: access, or trial sessions left.
  const canCreate = hasDmAccess || (account?.trial.remaining ?? 0) > 0;
  // Someone in a single campaign has nothing to choose between, unless they
  // can start another one from here.
  if (campaigns.length === 1 && !canCreate) throw redirect(303, `/campaigns/${campaigns[0].id}`);
  return {
    billingEnabled,
    canCreate,
    hasDmAccess,
    trial: account?.trial ?? null,
    campaigns: campaigns.map((campaign) => ({
      ...campaign,
      sessionCount: stats.get(campaign.id)?.sessionCount ?? 0,
      lastPlayedAt: stats.get(campaign.id)?.lastPlayedAt ?? null,
    })),
  };
};
