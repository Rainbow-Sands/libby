import { error, fail, redirect } from "@sveltejs/kit";
import { campaignRefusal, createCampaign, getDmAccount } from "@rainbot/db";
import { cleanName } from "$lib/server/campaign-access";
import { loginHref } from "$lib/login";
import { billing } from "$lib/server/billing";
import type { Actions, PageServerLoad } from "./$types";

// While billing is off, only a site admin or a DM one gave access may open a
// campaign. With billing on anyone may: a group needs one to record, and
// billing never stops a recording. Only the recaps wait.
const NOT_ALLOWED_FREE = "Libby is only taking on a few Dungeon Masters for now.";

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.user) {
    throw redirect(303, loginHref(url));
  }
  if (!billing) {
    const account = await getDmAccount(locals.user.id);
    if (!account || campaignRefusal(account)) throw error(403, NOT_ALLOWED_FREE);
    return { trial: account.hasDmAccess ? null : account.trial, waits: null };
  }
  // Only for what the page says about recaps, so failing to read it is no
  // reason to refuse.
  const account = await getDmAccount(locals.user.id).catch((cause: unknown) => {
    console.error("Could not read billing for the new campaign page:", cause);
    return null;
  });
  if (!account || account.hasDmAccess) return { trial: null, waits: null };
  const waits = campaignRefusal(account);
  return { trial: waits ? null : account.trial, waits };
};

export const actions: Actions = {
  default: async ({ request, locals }) => {
    if (!locals.user) throw error(401, "Please log in to create a campaign.");
    if (!billing) {
      const account = await getDmAccount(locals.user.id);
      if (!account || campaignRefusal(account)) throw error(403, NOT_ALLOWED_FREE);
    }

    const formData = await request.formData();
    const typedName = String(formData.get("name") ?? "");
    const name = cleanName(typedName, 200);
    const description = String(formData.get("description") ?? "").trim();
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
