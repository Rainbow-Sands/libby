import { error, fail, redirect } from "@sveltejs/kit";
import { canCreateCampaigns, createCampaign, getDmAccount } from "@rainbot/db";
import { cleanName } from "$lib/server/campaign-access";
import { loginHref } from "$lib/login";
import { billing } from "$lib/server/billing";
import type { Actions, PageServerLoad } from "./$types";

const NOT_ALLOWED =
  "Libby can't open a new campaign for you yet. See Run a game to subscribe, then try again.";
// While billing is off, as before billing: only an admin or a DM an admin
// gave access may open a campaign.
const NOT_ALLOWED_FREE = "Libby is only taking on a few Dungeon Masters for now.";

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
      throw error(403, billing ? NOT_ALLOWED : NOT_ALLOWED_FREE);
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
