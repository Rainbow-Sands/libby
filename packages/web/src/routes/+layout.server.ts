import { audioLimit, countOpenSessionProblems, isAdmin } from "@rainbot/db";
import { sharedBucketName } from "@rainbot/storage";
import { audioWarnings } from "$lib/server/audio-warnings";
import { billing } from "$lib/server/billing";
import { DEV_LOGIN } from "$lib/server/env";
import type { LayoutServerLoad } from "./$types";

async function countOpenFailures(): Promise<number> {
  const [problems, warnings] = await Promise.all([countOpenSessionProblems(), audioWarnings()]);
  return problems + warnings.length + (sharedBucketName() ? 1 : 0);
}

export const load: LayoutServerLoad = async ({ locals }) => {
  const admin = locals.user ? await isAdmin(locals.user.id) : false;
  return {
    user: locals.user,
    isAdmin: admin,
    // The account page is about running games and paying for them, so it is
    // linked only while billing is on.
    billingEnabled: !!billing,
    // Failures no admin has handled yet, for the badge on the Admin link, and
    // the failures page's warnings about the storage's settings.
    openFailures: admin ? await countOpenFailures() : 0,
    // For what the pages promise about recordings; null without a limit.
    audioKeepDays: audioLimit().days,
    // Shows the dev sign-in marker on every page while /auth/dev is on.
    devLogin: DEV_LOGIN,
    // The reader's zone from their tz cookie, for rendering times (see
    // $lib/reader-time); null until the browser has set it.
    timeZone: locals.timeZone,
  };
};
