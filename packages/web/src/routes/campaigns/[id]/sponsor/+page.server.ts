import { error, fail, redirect } from "@sveltejs/kit";
import {
  getCampaignAccess,
  getCampaignDmState,
  getCampaignName,
  listDmSponsorships,
} from "@rainbot/db";
import { billing } from "$lib/server/billing";
import { completeSponsorshipCheckout, startSponsorshipCheckout } from "$lib/server/billing/service";
import { loginHref } from "$lib/login";
import type { Actions, PageServerLoad } from "./$types";

const MAX_SPONSOR_MONTHS = 12;

// A member buys months of credit for the campaign's DM. The DM's own visit
// goes to their account page, where sponsorships are listed.
async function sponsorContext(campaignId: string, userId: string) {
  if (!billing?.sponsorshipsEnabled) {
    throw error(404, "Libby isn't taking sponsorships here.");
  }
  const [access, dmState, campaignName] = await Promise.all([
    getCampaignAccess(campaignId, userId),
    getCampaignDmState(campaignId),
    getCampaignName(campaignId),
  ]);
  if (!campaignName) throw error(404, "Campaign not found.");
  if (!access.isMember) throw error(403, "Only members of this campaign can sponsor its DM.");
  if (!dmState.dm) throw error(404, "This campaign has no DM to sponsor yet.");
  if (dmState.dm.id === userId) throw redirect(303, "/account");
  return { dmState: { ...dmState, dm: dmState.dm }, campaignName };
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
  if (!locals.user) throw redirect(303, loginHref(url));
  const { dmState, campaignName } = await sponsorContext(params.id, locals.user.id);

  const checkoutId = url.searchParams.get("sponsored");
  if (checkoutId && billing) {
    let months = 0;
    try {
      months =
        (await completeSponsorshipCheckout(billing, locals.user.id, checkoutId))?.months ?? 0;
    } catch (cause) {
      console.error(`Could not apply sponsorship checkout ${checkoutId}:`, cause);
    }
    throw redirect(303, months ? `?thanks=${months}` : "?pending=1");
  }

  const [prices, sponsorships] = await Promise.all([
    billing!.getPrices().catch((cause) => {
      console.error("Could not read the sponsorship price:", cause);
      return null;
    }),
    listDmSponsorships(dmState.dm.id),
  ]);
  const { dm } = dmState;
  const creditUntil = dm.dmCreditUntil && dm.dmCreditUntil > new Date() ? dm.dmCreditUntil : null;
  return {
    campaignId: params.id,
    campaignName,
    dmName: dm.username,
    // What the DM has, without the details of how they pay.
    coveredUntil: creditUntil,
    subscribed: ["active", "trialing", "past_due"].includes(dm.subscriptionStatus),
    canRun: dmState.canRun,
    monthPrice: prices?.sponsorMonth ?? null,
    maxMonths: MAX_SPONSOR_MONTHS,
    sponsorships: sponsorships.filter((sponsorship) => sponsorship.campaignId === params.id),
    thanks: Number.parseInt(url.searchParams.get("thanks") ?? "", 10) || 0,
    pending: url.searchParams.has("pending"),
  };
};

export const actions: Actions = {
  // Builds the checkout; the page opens it in Paddle's overlay.
  default: async ({ params, locals, request, url }) => {
    if (!locals.user) throw redirect(303, loginHref(url));
    const { dmState } = await sponsorContext(params.id, locals.user.id);
    const months = Number.parseInt(String((await request.formData()).get("months") ?? ""), 10);
    if (!Number.isInteger(months) || months < 1 || months > MAX_SPONSOR_MONTHS) {
      return fail(400, { message: `Pick between 1 and ${MAX_SPONSOR_MONTHS} months.` });
    }
    try {
      return {
        checkout: await startSponsorshipCheckout(billing!, locals.user, {
          dmUserId: dmState.dm.id,
          sponsorUserId: locals.user.id,
          campaignId: params.id,
          months,
        }),
      };
    } catch (cause) {
      console.error(`Could not start a sponsorship checkout for ${locals.user.id}:`, cause);
      return fail(502, {
        message: "Libby couldn't open the payment desk just now. Try again in a minute.",
      });
    }
  },
};
