import { error } from "@sveltejs/kit";
import { cancelWorldEditProposal } from "@rainbot/db";
import { z } from "zod";
import type { RequestHandler } from "./$types";

// Cancels a proposal Libby made to this person, so a restored conversation or
// another tab can no longer apply it. Only their own unapplied proposals in
// this campaign are touched; anything else is quietly left alone.
export const DELETE: RequestHandler = async ({ params, locals }) => {
  if (!locals.user) throw error(401, "You must be logged in.");
  if (!z.uuid().safeParse(params.proposalId).success) throw error(404, "Proposal not found.");
  await cancelWorldEditProposal(params.id, locals.user.id, params.proposalId);
  return new Response(null, { status: 204 });
};
