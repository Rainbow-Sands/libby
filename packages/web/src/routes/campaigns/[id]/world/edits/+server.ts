import { error, json } from "@sveltejs/kit";
import {
  WorldEditError,
  applyWorldEditProposal,
  describeSpellingCorrection,
  getCampaignAccess,
} from "@rainbot/db";
import { z } from "zod";
import type { RequestHandler } from "./$types";

// The browser names a proposal Libby made; the edit itself never comes from
// the request, so nobody can write changes or standing corrections Libby did
// not propose to them.
const applySchema = z.strictObject({ proposalId: z.uuid() });

// Applies a change Libby proposed, exactly as the person reviewed it. Any
// campaign member (or admin) may apply the proposals made to them.
export const POST: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.user) throw error(401, "You must be logged in.");
  const access = await getCampaignAccess(params.id, locals.user.id);
  if (!access.canAccess) throw error(403, "You cannot change this campaign.");

  const parsed = applySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: "That change is not valid." }, { status: 400 });
  try {
    const { editId, preview } = await applyWorldEditProposal(
      params.id,
      locals.user.id,
      parsed.data.proposalId,
    );
    // What a spelling fix actually changed, counted from the edit as written,
    // and what still has the old spelling, for the card to say after applying.
    const report =
      preview.spelling
        .map((correction) => describeSpellingCorrection(correction, true))
        .join(" ") || null;
    return json({ editId, preview, report });
  } catch (err) {
    if (err instanceof WorldEditError) return json({ error: err.message }, { status: err.status });
    throw err;
  }
};
