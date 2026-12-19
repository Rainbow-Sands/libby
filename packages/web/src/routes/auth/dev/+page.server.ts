import { error, fail, redirect } from "@sveltejs/kit";
import { listUsersForAdmin, recordUserSignIn, setDmFreeAccess } from "@rainbot/db";
import { safeReturnTo } from "$lib/login";
import { devUserId } from "$lib/server/dev-login";
import { DEV_LOGIN } from "$lib/server/env";
import { setSessionCookie } from "$lib/server/session";
import type { Actions, PageServerLoad } from "./$types";

// Local development only: sign in as any local user without Discord. Off
// unless DEV_LOGIN (see $lib/server/dev-login), and then this route does not
// exist as far as anyone can tell: 404, never 403.
function requireDevLogin(): void {
  if (!DEV_LOGIN) throw error(404, "Not Found");
}

export const load: PageServerLoad = async ({ url }) => {
  requireDevLogin();
  const users = await listUsersForAdmin();
  return {
    returnTo: safeReturnTo(url.searchParams.get("returnTo"), url.origin),
    users: users.map(({ id, username, isAdmin, dmFreeAccessSince }) => ({
      id,
      username,
      isAdmin,
      freeAccess: !!dmFreeAccessSince,
    })),
  };
};

export const actions: Actions = {
  default: async ({ request, cookies, url }) => {
    requireDevLogin();
    const form = await request.formData();
    const username = String(form.get("username") ?? "").trim();
    if (!username || username.length > 100) {
      return fail(400, { message: "Libby needs a name of 1 to 100 characters to sign you in." });
    }
    const givenId = String(form.get("id") ?? "").trim();
    const id = /^\d{17,20}$/.test(givenId) ? givenId : devUserId(username);
    const user = { id, username };

    // Like a Discord sign-in, this only ever grants admin.
    await recordUserSignIn(user, { isAdmin: form.get("admin") === "on", source: "dev_sign_in" });
    // "Can run games" is free access, recorded as given by the user themself.
    if (form.get("subscribed") === "on") await setDmFreeAccess(id, id, true);
    setSessionCookie(cookies, user);

    const returnTo = safeReturnTo(String(form.get("returnTo") ?? ""), url.origin);
    throw redirect(303, returnTo ?? "/");
  },
};
