import { error, fail, redirect } from "@sveltejs/kit";
import { campaignRefusal, createCampaign, getDmAccount, type CampaignRefusal } from "@rainbot/db";
import { cleanName } from "$lib/server/campaign-access";
import { loginHref } from "$lib/login";
import { billing } from "$lib/server/billing";
import type { Actions, PageServerLoad } from "./$types";

// While billing is off, only a site admin or a DM one gave access may open a
// campaign. With billing on, "Run a game" explains how to get access.
const NOT_ALLOWED_FREE = "Libby is only taking on a few Dungeon Masters for now.";

export const load: PageServerLoad = async ({ locals, url, request }) => {
  if (!locals.user) {
    throw redirect(303, loginHref(url));
  }
  // Without access or trial sessions left, "Run a game" says so and explains
  // how to get them. After a refused submit this runs again for the POST; the
  // form stays, so nothing typed is lost.
  const account = await getDmAccount(locals.user.id);
  if (!account || campaignRefusal(account)) {
    if (!billing) throw error(403, NOT_ALLOWED_FREE);
    if (request.method === "POST") return { trial: null };
    throw redirect(303, "/run-a-game?from=new-campaign");
  }
  return { trial: account.hasDmAccess ? null : account.trial };
};

export const actions: Actions = {
  default: async ({ request, locals }) => {
    if (!locals.user) throw error(401, "Please log in to create a campaign.");
    const account = await getDmAccount(locals.user.id);
    const refusal: CampaignRefusal | null = account
      ? campaignRefusal(account)
      : { reason: "not_subscribed", action: "subscribe" };
    if (refusal && !billing) throw error(403, NOT_ALLOWED_FREE);

    const formData = await request.formData();
    const typedName = String(formData.get("name") ?? "");
    const name = cleanName(typedName, 200);
    const description = String(formData.get("description") ?? "").trim();
    // Access ended while the form was open.
    if (refusal) return fail(403, { refusal, name: typedName, description });
    if (!name) {
      return fail(400, {
        message: "Give the campaign a name of up to 200 characters.",
        name: typedName,
        description,
      });
    }

    const campaign = await createCampaign({
      name,
      description: description || null,
      dm: locals.user,
    });
    throw redirect(303, `/campaigns/${campaign.id}/members`);
  },
};
