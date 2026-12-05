import { fail } from "@sveltejs/kit";
import {
  SUBSCRIPTION_STATUSES,
  listUsersForAdmin,
  setSubscriptionStatus,
  type SubscriptionStatus,
} from "@rainbot/db";
import { requireAdmin, requireAdminPage } from "$lib/server/admin";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  await requireAdminPage(locals.user, url);
  return { users: await listUsersForAdmin() };
};

function isSubscriptionStatus(value: unknown): value is SubscriptionStatus {
  return SUBSCRIPTION_STATUSES.includes(value as SubscriptionStatus);
}

export const actions: Actions = {
  subscription: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const formData = await request.formData();
    const userId = String(formData.get("userId") ?? "");
    const status = formData.get("status");
    if (!isSubscriptionStatus(status)) {
      return fail(400, { userId, message: "Pick a subscription status." });
    }
    if (!(await setSubscriptionStatus(userId, status))) {
      return fail(404, { userId, message: "That member no longer exists." });
    }
    return { saved: userId };
  },
};
