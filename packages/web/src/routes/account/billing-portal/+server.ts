import { error, redirect } from "@sveltejs/kit";
import { billing } from "$lib/server/billing";
import { openBillingPortal } from "$lib/server/billing/service";
import { loginHref } from "$lib/login";
import type { RequestHandler } from "./$types";

// "Manage subscription": a fresh link to Paddle's customer portal, where the
// DM changes their card, sees receipts or cancels. A plain link leads here,
// not a form, so the redirect off-site needs no form-action exception.
// Portal links are short-lived, so one is made on every visit.
export const GET: RequestHandler = async ({ locals, url }) => {
  if (!locals.user) throw redirect(303, loginHref(url));
  if (!billing) throw error(404, "Libby isn't taking subscriptions here.");
  let portalUrl: string | null;
  try {
    portalUrl = await openBillingPortal(billing, locals.user.id);
  } catch (cause) {
    console.error(`Could not open the billing portal for ${locals.user.id}:`, cause);
    throw error(502, "Libby couldn't open your billing details just now. Try again in a minute.");
  }
  throw redirect(303, portalUrl ?? "/run-a-game");
};
