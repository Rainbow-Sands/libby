import type { AdminRoleSource, RevokeAdminResult } from "@rainbot/db";

// Wording and rules for removing site admin on Admin › Members, shared by the
// page and its action. The database enforces the same rules (revokeAdmin);
// this only says why the button is missing.

export interface MemberAdminState {
  id: string;
  isAdmin: boolean;
}

// Why the viewer can't remove this member's admin, or null when they can.
// Only asked about admins.
export function revokeUnavailableReason(
  member: MemberAdminState,
  viewerId: string,
  adminCount: number,
): string | null {
  if (member.id === viewerId) {
    return adminCount <= 1
      ? "You're Libby's only admin, so your admin access stays on."
      : "Libby won't remove your own admin access. Another admin can.";
  }
  if (adminCount <= 1) return "Libby needs at least one admin, so this one stays.";
  return null;
}

export const STILL_LISTED_BEFORE =
  "They're still listed in ADMIN_DISCORD_IDS, so Libby will make them an admin again the next time they sign in. Take them out of ADMIN_DISCORD_IDS too.";

export const STILL_LISTED_ROW =
  "Still in ADMIN_DISCORD_IDS: Libby makes them an admin again at their next sign-in.";

export const LISTED_ADMIN_ROW =
  "In ADMIN_DISCORD_IDS: removing admin here lasts only until their next sign-in.";

export const REVOKE_REFUSALS: Record<Exclude<RevokeAdminResult, "revoked">, string> = {
  self: "Libby won't remove your own admin access. Another admin can.",
  last_admin: "Libby needs at least one admin, so this one stays.",
  not_admin: "That member isn't an admin any more.",
  actor_not_admin: "You're no longer an admin, so Libby didn't change anything.",
  not_found: "That member no longer exists.",
};

export const SOURCE_LABELS: Record<AdminRoleSource, string> = {
  env: "ADMIN_DISCORD_IDS at sign-in",
  dev_sign_in: "Dev sign-in",
  admin_page: "Members page",
};
