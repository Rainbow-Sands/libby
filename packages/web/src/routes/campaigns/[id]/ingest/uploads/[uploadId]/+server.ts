import { error, json } from "@sveltejs/kit";
import { whatBecameOf } from "$lib/server/keep-upload";
import type { RequestHandler } from "./$types";

// What became of an upload whose answer was lost. It only ever tells people about
// their own (uploadedSessionId), so it needs no database to know who may ask,
// and can say that an upload is safe while the database is away.
export const GET: RequestHandler = async ({ params, locals, url }) => {
  if (!locals.user) throw error(401, "Please log in to upload a session.");
  const kind = url.searchParams.get("kind") === "tracks" ? "tracks" : "room";
  try {
    const { state, sessionId } = await whatBecameOf(
      kind,
      params.id,
      locals.user.id,
      params.uploadId,
    );
    return json({ state, url: `/campaigns/${params.id}/sessions/${sessionId}` });
  } catch (cause) {
    console.error(
      `[ingest] could not tell what became of ${kind} upload ${params.uploadId}:`,
      cause,
    );
    throw error(503, "Unknown");
  }
};
