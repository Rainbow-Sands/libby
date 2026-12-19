import { redirect } from "@sveltejs/kit";
import { safeReturnTo } from "$lib/login";
import type { PageServerLoad } from "./$types";

// Libby's login page. Pages that need a login redirect here rather than
// straight to Discord (see $lib/login), and the person goes on by clicking.
export const load: PageServerLoad = ({ url, locals }) => {
  const returnTo = safeReturnTo(url.searchParams.get("returnTo"), url.origin);
  if (locals.user) throw redirect(303, returnTo ?? "/");
  return { returnTo };
};
