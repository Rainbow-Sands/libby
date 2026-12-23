import { error, redirect } from "@sveltejs/kit";
import { campaignRefusal, getDmAccount, listDmSponsorships } from "@rainbot/db";
import { billing } from "$lib/server/billing";
import { completeSubscriptionCheckout } from "$lib/server/billing/service";
import { loginHref } from "$lib/login";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.user) throw redirect(303, loginHref(url));
  if (!billing) throw error(404, "Libby isn't taking subscriptions here.");

  // Back from checkout: store the subscription now instead of waiting for the
  // webhook, then drop the checkout id from the address.
  const checkoutId = url.searchParams.get("checkout");
  if (checkoutId && billing) {
    let synced = false;
    try {
      synced = await completeSubscriptionCheckout(billing, locals.user.id, checkoutId);
    } catch (cause) {
      console.error(`Could not sync checkout ${checkoutId}:`, cause);
    }
    throw redirect(303, synced ? "/account?welcome=1" : "/account?pending=1");
  }

  const [account, sponsorships, prices] = await Promise.all([
    getDmAccount(locals.user.id),
    listDmSponsorships(locals.user.id),
    billing?.getPrices().catch((cause) => {
      console.error("Could not read the subscription price:", cause);
      return null;
    }) ?? null,
  ]);
  if (!account) throw error(404, "Libby can't find your library card. Log out and in again.");
  return {
    account,
    refusal: campaignRefusal(account),
    sponsorships,
    billingEnabled: !!billing,
    price: prices?.subscription ?? null,
    welcome: url.searchParams.has("welcome"),
    pending: url.searchParams.has("pending"),
  };
};
