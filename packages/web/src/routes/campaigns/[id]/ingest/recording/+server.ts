import { error, json } from "@sveltejs/kit";
import { getCampaignAccess } from "@rainbot/db";
import { uploadObjectKey } from "@rainbot/storage";
import { randomUUID } from "node:crypto";
import { describeFileProblem } from "$lib/audio-file";
import { readPast, storedExtension, streamToAudioBucket } from "$lib/server/audio-upload";
import { isTooLarge, keepUpload, sessionIdToFill, whileArriving } from "$lib/server/keep-upload";
import { UPLOAD_NOT_SAVED, UPLOAD_UNCERTAIN } from "$lib/upload-result";
import type { RequestHandler } from "./$types";

// One recording of the whole table. The browser sends the file as the raw
// request body, so a long recording streams to the audio bucket without being
// held in memory; the details come in the query string.
export const POST: RequestHandler = async ({ request, params, locals, url }) => {
  if (!locals.user) throw error(401, "Please log in to upload a session.");
  const access = await getCampaignAccess(params.id, locals.user.id).catch(
    async (cause: unknown) => {
      console.error(`[ingest] could not check who uploads to campaign ${params.id}:`, cause);
      await readPast(request.body);
      throw error(503, UPLOAD_NOT_SAVED);
    },
  );
  if (!access.isMember) throw error(403, "You are not a member of this campaign.");

  const name = url.searchParams.get("name") || "That file";
  const startedAt = new Date(url.searchParams.get("playedAt") ?? "");
  if (Number.isNaN(startedAt.getTime())) throw error(400, "Choose when the session was played.");
  const speakersParam = url.searchParams.get("speakers");
  const expectedSpeakers = speakersParam ? Number(speakersParam) : null;
  if (
    expectedSpeakers !== null &&
    (!Number.isInteger(expectedSpeakers) || expectedSpeakers < 1 || expectedSpeakers > 20)
  ) {
    throw error(400, "People talking must be a number from 1 to 20.");
  }
  if (!request.body) throw error(400, "The recording is empty.");

  const { id: campaignId } = params;
  const { id: userId } = locals.user;
  const { body } = request;
  const sessionId = await sessionIdToFill(
    "room",
    campaignId,
    userId,
    url.searchParams.get("upload"),
  );
  return whileArriving(sessionId, async () => {
    const attempt = randomUUID().slice(0, 8);
    const objectKey = uploadObjectKey(sessionId, attempt, `recording${storedExtension(name)}`);
    const problem = await streamToAudioBucket(
      objectKey,
      body,
      request.headers.get("content-type") || "application/octet-stream",
    ).catch((cause: unknown) => {
      if (isTooLarge(cause)) throw cause;
      console.error(`[ingest] could not store the recording of ${sessionId}:`, cause);
      throw error(503, UPLOAD_NOT_SAVED);
    });
    if (problem) throw error(400, describeFileProblem(name, problem));

    const kept = await keepUpload({
      version: 1,
      kind: "room",
      sessionId,
      campaignId,
      userId,
      startedAt,
      recordingObjectKey: objectKey,
      expectedSpeakers,
    });
    if (kept === "no-campaign") throw error(404, "Campaign not found.");
    if (kept === "failed") throw error(503, UPLOAD_NOT_SAVED);
    if (kept === "unknown") throw error(503, UPLOAD_UNCERTAIN);
    if (kept === "pending") return json({ pending: true }, { status: 202 });
    return json({ sessionId, url: `/campaigns/${campaignId}/sessions/${sessionId}` });
  });
};
