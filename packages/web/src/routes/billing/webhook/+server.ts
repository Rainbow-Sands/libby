import { error, text } from "@sveltejs/kit";
import { billing } from "$lib/server/billing";
import { handleBillingWebhook } from "$lib/server/billing/service";
import type { RequestHandler } from "./$types";

// The billing provider's webhook (Paddle: a notification destination at
// <ORIGIN>/billing/webhook). The body must be read raw: the signature covers
// the exact bytes. Paddle posts JSON, which SvelteKit's form CSRF check
// leaves alone.
export const POST: RequestHandler = async ({ request }) => {
  if (!billing) throw error(404, "Billing is not set up here.");
  const result = await handleBillingWebhook(billing, await request.text(), request.headers);
  return text(result.body, { status: result.status });
};
