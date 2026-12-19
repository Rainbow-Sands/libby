import { fail } from "@sveltejs/kit";
import {
  SUBSCRIPTION_STATUSES,
  listAdminRoleChanges,
  listUsersForAdmin,
  revokeAdmin,
  setSubscriptionStatus,
  type SubscriptionStatus,
} from "@rainbot/db";
import { REVOKE_REFUSALS } from "$lib/admin-members";
import { requireAdmin, requireAdminPage } from "$lib/server/admin";
import { ADMIN_DISCORD_IDS } from "$lib/server/env";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  const viewerId = await requireAdminPage(locals.user, url);
  const [users, adminChanges] = await Promise.all([listUsersForAdmin(), listAdminRoleChanges()]);
  return {
    viewerId,
    users: users.map((user) => ({ ...user, listedInEnv: ADMIN_DISCORD_IDS.has(user.id) })),
    adminChanges,
  };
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

  // Removes another member's site admin. revokeAdmin refuses your own and the
  // last admin's in the same transaction that makes the change.
  revokeAdmin: async ({ request, locals }) => {
    const actorId = await requireAdmin(locals.user);
    const formData = await request.formData();
    const userId = String(formData.get("userId") ?? "");
    const result = await revokeAdmin(actorId, userId);
    if (result !== "revoked") {
      const status = result === "not_found" ? 404 : result === "actor_not_admin" ? 403 : 409;
      return fail(status, { userId, revokeError: REVOKE_REFUSALS[result] });
    }
    return { revoked: userId, stillListed: ADMIN_DISCORD_IDS.has(userId) };
  },
};
