import { countOpenSessionProblems, isAdmin } from "@rainbot/db";
import { sharedBucketName } from "@rainbot/storage";
import { billing } from "$lib/server/billing";
import { DEV_LOGIN } from "$lib/server/env";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ locals }) => {
  const admin = locals.user ? await isAdmin(locals.user.id) : false;
  return {
    user: locals.user,
    isAdmin: admin,
    // The account page is about running games and paying for them, so it is
    // linked only while billing is on.
    billingEnabled: !!billing,
    // Failures no admin has handled yet, for the badge on the Admin link, and
    // the failures page's warning about one bucket for everything.
    openFailures: admin ? (await countOpenSessionProblems()) + (sharedBucketName() ? 1 : 0) : 0,
    // Shows the dev sign-in marker on every page while /auth/dev is on.
    devLogin: DEV_LOGIN,
    // The reader's zone from their tz cookie, for rendering times (see
    // $lib/reader-time); null until the browser has set it.
    timeZone: locals.timeZone,
  };
};
