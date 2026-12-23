import { redirect } from "@sveltejs/kit";
import {
  campaignRefusal,
  getCampaignSessionStats,
  getCampaignsForUser,
  getDmAccount,
} from "@rainbot/db";
import { billing } from "$lib/server/billing";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const billingEnabled = !!billing;
  if (!locals.user) {
    return {
      campaigns: [],
      canCreate: false,
      hasDmAccess: false,
      billingEnabled,
      trial: null,
      refusal: null,
    };
  }
  const [campaigns, stats, account] = await Promise.all([
    getCampaignsForUser(locals.user.id),
    getCampaignSessionStats(),
    getDmAccount(locals.user.id),
  ]);
  const hasDmAccess = account?.hasDmAccess ?? false;
  const refusal = account && campaignRefusal(account);
  // With billing on anyone may: without a subscription only the recaps wait.
  const canCreate = billingEnabled || (!!account && !refusal);
  // Someone in a single campaign has nothing to choose between, unless they
  // would start another one from here.
  if (campaigns.length === 1 && (!account || refusal))
    throw redirect(303, `/campaigns/${campaigns[0].id}`);
  return {
    billingEnabled,
    canCreate,
    hasDmAccess,
    trial: account?.trial ?? null,
    refusal,
    campaigns: campaigns.map((campaign) => ({
      ...campaign,
      sessionCount: stats.get(campaign.id)?.sessionCount ?? 0,
      lastPlayedAt: stats.get(campaign.id)?.lastPlayedAt ?? null,
    })),
  };
};
