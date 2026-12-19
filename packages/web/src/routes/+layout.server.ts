import { isAdmin } from "@rainbot/db";
import { DEV_LOGIN } from "$lib/server/env";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ locals }) => {
  return {
    user: locals.user,
    isAdmin: locals.user ? await isAdmin(locals.user.id) : false,
    // Shows the dev sign-in marker on every page while /auth/dev is on.
    devLogin: DEV_LOGIN,
    // The reader's zone from their tz cookie, for rendering times (see
    // $lib/reader-time); null until the browser has set it.
    timeZone: locals.timeZone,
  };
};
