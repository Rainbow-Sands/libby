import { error, redirect } from "@sveltejs/kit";
import { isAdmin } from "@rainbot/db";

// Pages under /admin: sends a signed-out visitor to sign in, refuses others.
export async function requireAdminPage(user: App.Locals["user"], url: URL): Promise<string> {
  if (!user) {
    throw redirect(303, `/auth/login?returnTo=${encodeURIComponent(url.pathname)}`);
  }
  await requireAdmin(user);
  return user.id;
}

export async function requireAdmin(user: App.Locals["user"]): Promise<string> {
  if (!user) throw error(401, "Please log in.");
  if (!(await isAdmin(user.id))) throw error(403, "Only admins can see this page.");
  return user.id;
}
