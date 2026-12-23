import { error, fail, redirect } from "@sveltejs/kit";
import { campaignRefusal, dmTrialSessions, getDmAccount } from "@rainbot/db";
import { billing } from "$lib/server/billing";
import { startSubscriptionCheckout } from "$lib/server/billing/service";
import { loginHref } from "$lib/login";
import type { Actions, PageServerLoad } from "./$types";

// Where "Run a game" leads: what Libby does for a DM, the price, the trial,
// and the way to subscribe. Signed-out visitors can read it.
export const load: PageServerLoad = async ({ locals, url }) => {
  if (!billing) throw error(404, "Libby isn't taking subscriptions here.");
  const [account, prices] = await Promise.all([
    locals.user ? getDmAccount(locals.user.id) : null,
    billing?.getPrices().catch((cause) => {
      console.error("Could not read the subscription price:", cause);
      return null;
    }) ?? null,
  ]);
  const refusal = account && campaignRefusal(account);
  return {
    refusal,
    // Sent here from the new campaign form, and still without access.
    refused: url.searchParams.get("from") === "new-campaign" && !!refusal,
    price: prices?.subscription ?? null,
    trialLimit: account?.trial.limit ?? dmTrialSessions(),
    trialRemaining: account?.trial.remaining ?? dmTrialSessions(),
    hasDmAccess: account?.hasDmAccess ?? false,
    subscribed: account
      ? account.subscriptionStatus !== "none" && account.subscriptionStatus !== "canceled"
      : false,
  };
};

export const actions: Actions = {
  // Builds the checkout; the page opens it in Paddle's overlay.
  subscribe: async ({ locals }) => {
    if (!locals.user) throw redirect(303, loginHref("/run-a-game"));
    if (!billing) throw error(404, "Libby isn't taking subscriptions here.");
    try {
      return { checkout: await startSubscriptionCheckout(billing, locals.user) };
    } catch (cause) {
      console.error(`Could not start checkout for ${locals.user.id}:`, cause);
      return fail(502, {
        message: "Libby couldn't open the payment desk just now. Try again in a minute.",
      });
    }
  },
};
