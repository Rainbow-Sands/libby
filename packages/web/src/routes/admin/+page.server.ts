import { fail } from "@sveltejs/kit";
import {
  listAdminRoleChanges,
  dmTrialSessions,
  listRecentDmGrants,
  listUsersForAdmin,
  revokeAdmin,
  setDmFreeAccess,
} from "@rainbot/db";
import { REVOKE_REFUSALS } from "$lib/admin-members";
import { requireAdmin, requireAdminPage } from "$lib/server/admin";
import { ADMIN_DISCORD_IDS } from "$lib/server/env";
import { billing } from "$lib/server/billing";
import { adminGrantCredit, adminRevokeCredit } from "$lib/server/billing/service";
import type { Actions, PageServerLoad } from "./$types";

const MAX_GRANT_MONTHS = 36;

export const load: PageServerLoad = async ({ locals, url }) => {
  const viewerId = await requireAdminPage(locals.user, url);
  const [users, adminChanges, grants] = await Promise.all([
    listUsersForAdmin(),
    listAdminRoleChanges(),
    listRecentDmGrants(),
  ]);
  return {
    viewerId,
    users: users.map((user) => ({ ...user, listedInEnv: ADMIN_DISCORD_IDS.has(user.id) })),
    adminChanges,
    grants,
    trialLimit: dmTrialSessions(),
    billingEnabled: !!billing,
  };
};

function userIdFrom(formData: FormData): string {
  return String(formData.get("userId") ?? "");
}

// The credit is saved before the provider is told; if telling it fails, the
// admin hears so and the DM has access anyway.
const PROVIDER_FAILED =
  "Libby saved that, but the payment desk didn't take the change to the next charge. Try again in a minute.";

export const actions: Actions = {
  credit: async ({ request, locals }) => {
    const adminId = await requireAdmin(locals.user);
    const formData = await request.formData();
    const userId = userIdFrom(formData);
    const months = Number.parseInt(String(formData.get("months") ?? ""), 10);
    if (!Number.isInteger(months) || months < 1 || months > MAX_GRANT_MONTHS) {
      return fail(400, { userId, message: `Give between 1 and ${MAX_GRANT_MONTHS} months.` });
    }
    try {
      await adminGrantCredit(billing, userId, months, adminId);
    } catch (cause) {
      console.error(`Could not give ${userId} ${months} months:`, cause);
      return fail(502, { userId, message: PROVIDER_FAILED });
    }
    return { saved: userId };
  },
  revokeCredit: async ({ request, locals }) => {
    const adminId = await requireAdmin(locals.user);
    const userId = userIdFrom(await request.formData());
    const change = await adminRevokeCredit(userId, adminId);
    if (!change.applied) return fail(409, { userId, message: "They have no credit to take back." });
    // Libby can't tell which part of a subscriber's wait was paid for, so the
    // next charge stays where the credit put it.
    const subscribed = ["active", "trialing"].includes(change.subscriptionStatus);
    return {
      saved: userId,
      note: subscribed
        ? "Credit taken back. Their next charge stays where it was; move it in Paddle if it should come sooner."
        : null,
    };
  },
  freeAccess: async ({ request, locals }) => {
    const adminId = await requireAdmin(locals.user);
    const formData = await request.formData();
    const userId = userIdFrom(formData);
    const on = formData.get("on") === "true";
    if (!(await setDmFreeAccess(userId, adminId, on))) {
      return fail(409, {
        userId,
        message: "That changed while you were looking. Libby has reloaded it.",
      });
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
