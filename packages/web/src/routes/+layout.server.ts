import { countOpenSessionProblems, isAdmin } from "@rainbot/db";
import { DEV_LOGIN } from "$lib/server/env";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ locals }) => {
  const admin = locals.user ? await isAdmin(locals.user.id) : false;
  return {
    user: locals.user,
    isAdmin: admin,
    // Failures no admin has handled yet, for the badge on the Admin link.
    openFailures: admin ? await countOpenSessionProblems() : 0,
    // Shows the dev sign-in marker on every page while /auth/dev is on.
    devLogin: DEV_LOGIN,
    // The reader's zone from their tz cookie, for rendering times (see
    // $lib/reader-time); null until the browser has set it.
    timeZone: locals.timeZone,
  };
};
