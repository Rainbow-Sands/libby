import { error, fail, redirect } from "@sveltejs/kit";
import { canCreateCampaigns, createCampaign, getDmAccount } from "@rainbot/db";
import { cleanName } from "$lib/server/campaign-access";
import { loginHref } from "$lib/login";
import { billing } from "$lib/server/billing";
import type { Actions, PageServerLoad } from "./$types";

// While billing is off, only a site admin or a DM one gave access may open a
// campaign. With billing on, "Run a game" explains how to get access.
const NOT_ALLOWED_FREE =
  "Libby needs a site admin to give you access before you can start a campaign.";

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.user) {
    throw redirect(303, loginHref(url));
  }
  // Without access or trial sessions left, "Run a game" explains how to get them.
  const account = await getDmAccount(locals.user.id);
  if (!account || (!account.hasDmAccess && account.trial.remaining === 0)) {
    if (!billing) throw error(403, NOT_ALLOWED_FREE);
    throw redirect(303, "/run-a-game");
  }
  return { trial: account.hasDmAccess ? null : account.trial };
};

export const actions: Actions = {
  default: async ({ request, locals }) => {
    if (!locals.user) throw error(401, "Please log in to create a campaign.");
    if (!(await canCreateCampaigns(locals.user.id))) {
      if (!billing) throw error(403, NOT_ALLOWED_FREE);
      throw redirect(303, "/run-a-game");
    }

    const formData = await request.formData();
    const name = cleanName(formData.get("name"), 200);
    const description = String(formData.get("description") ?? "").trim();
    if (!name) {
      return fail(400, {
        message: "Give the campaign a name of up to 200 characters.",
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
