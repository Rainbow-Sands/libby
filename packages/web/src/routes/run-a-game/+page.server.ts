import { error, fail, redirect } from "@sveltejs/kit";
import {
  audioLimit,
  campaignRefusal,
  dmTrialSessions,
  getDmAccount,
  hasRecapsAndWorld,
} from "@rainbot/db";
import { billing } from "$lib/server/billing";
import { startSubscriptionCheckout } from "$lib/server/billing/service";
import { loginHref } from "$lib/login";
import type { Actions, PageServerLoad } from "./$types";

// Where "Run a game" leads: what Libby does for a DM, the price, the trial,
// and the way to subscribe. Signed-out visitors can read it.
export const load: PageServerLoad = async ({ locals }) => {
  if (!billing) throw error(404, "Libby isn't taking subscriptions here.");
  const [account, prices] = await Promise.all([
    locals.user ? getDmAccount(locals.user.id) : null,
    billing?.getPrices().catch((cause) => {
      console.error("Could not read the subscription price:", cause);
      return null;
    }) ?? null,
  ]);
  const refusal = account && campaignRefusal(account);
  // Only the words for a limit on audio say what is on the shelf.
  const hasShelf =
    locals.user !== null && refusal !== null && audioLimit().days !== null
      ? await hasRecapsAndWorld(locals.user.id).catch((cause: unknown) => {
          console.error(`Could not read what ${locals.user?.id} has on the shelf:`, cause);
          return false;
        })
      : false;
  return {
    refusal,
    hasShelf,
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
