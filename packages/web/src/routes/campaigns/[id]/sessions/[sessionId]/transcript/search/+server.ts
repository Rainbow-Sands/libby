import { error, json } from "@sveltejs/kit";
import { getCampaignAccess, getSessionDetail, searchTranscriptLines } from "@rainbot/db";
import { sessionTranscriptLines } from "$lib/server/transcript-lines";
import type { TranscriptSearchResponse } from "$lib/transcript";
import type { RequestHandler } from "./$types";

// Matches are sent this many at a time; the find bar asks for the next
// chunk (`offset`) when you step past the ones it has.
const MATCH_LIMIT = 1000;
const MAX_QUERY_LENGTH = 200;

// Lines of the session containing `q`, so the find bar can count and step
// through matches outside the loaded window: a chunk from the `offset`th
// match, or around the first match at or after the line key `from`.
export const GET: RequestHandler = async ({ params, locals, url }) => {
  if (!locals.user) throw error(401, "Please log in to search this transcript.");

  const query = (url.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH);
  const [session, access] = await Promise.all([
    getSessionDetail(params.sessionId),
    getCampaignAccess(params.id, locals.user.id),
  ]);
  if (!session || session.campaignId !== params.id) throw error(404, "Session not found.");
  if (!access.canAccess) throw error(403, "You cannot view this campaign.");

  const { lines, origin } = await sessionTranscriptLines(session);
  const from = url.searchParams.get("from");
  // A match number is plain digits; anything else starts at the first.
  const offsetParam = url.searchParams.get("offset") ?? "";
  const offset = /^\d{1,9}$/.test(offsetParam) ? Number(offsetParam) : 0;
  const start = { ...(from !== null ? { from } : {}), ...(offset > 0 ? { offset } : {}) };
  const result = searchTranscriptLines(lines, query, MATCH_LIMIT, start, origin);
  return json({ query, ...result } satisfies TranscriptSearchResponse);
};
