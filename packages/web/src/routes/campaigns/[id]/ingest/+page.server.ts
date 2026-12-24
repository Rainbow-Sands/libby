import { error, fail, redirect } from "@sveltejs/kit";
import {
  getCampaignAccess,
  getCampaignDetail,
  getCampaignDmState,
  type CampaignDetail,
  type UploadedTrack,
} from "@rainbot/db";
import { discardAudio, uploadObjectKey } from "@rainbot/storage";
import { randomUUID } from "node:crypto";
import { describeFileProblem } from "$lib/audio-file";
import {
  MultipartFormError,
  multipartParts,
  readPast,
  storedExtension,
  streamToAudioBucket,
} from "$lib/server/audio-upload";
import { isTooLarge, keepUpload, sessionIdToFill, whileArriving } from "$lib/server/keep-upload";
import {
  CHOOSE_ANOTHER_SPEAKER,
  describeGoneSpeaker,
  UPLOAD_NOT_SAVED,
  UPLOAD_UNCERTAIN,
} from "$lib/upload-result";
import type { Actions, PageServerLoad, RequestEvent } from "./$types";

export const load: PageServerLoad = async ({ params, locals }) => {
  if (!locals.user) throw redirect(303, "/");

  const [access, campaign, dmState] = await Promise.all([
    getCampaignAccess(params.id, locals.user.id),
    getCampaignDetail(params.id),
    // Billing never stops an upload, and neither does failing to read it.
    getCampaignDmState(params.id).catch((cause: unknown) => {
      console.error(`Could not read billing for campaign ${params.id}:`, cause);
      return null;
    }),
  ]);
  if (!access.isMember) throw error(403, "You are not a member of this campaign.");
  if (!campaign) throw error(404, "Campaign not found.");

  return {
    campaign,
    // As on the session's page.
    canDelete:
      access.isAdmin ||
      campaign.members.some(({ id, role }) => role === "dm" && id === locals.user!.id),
    // The upload is kept, and written up once billing is active.
    waits: dmState !== null && !dmState.canRun,
    trialRemaining: dmState?.onTrial ? dmState.trial.remaining : null,
  };
};

export const actions: Actions = {
  default: async (event) => {
    const { params, locals, url } = event;
    if (!locals.user) throw error(401, "Please log in to ingest audio.");

    const { id: userId } = locals.user;
    const uploadId = url.searchParams.get("upload");
    let campaign: CampaignDetail | null;
    let sessionId: string;
    try {
      [campaign, sessionId] = await Promise.all([
        getCampaignDetail(params.id),
        sessionIdToFill("tracks", params.id, userId, uploadId),
      ]);
    } catch (cause) {
      console.error(`[ingest] could not check who uploads to campaign ${params.id}:`, cause);
      await readPast(event.request.body);
      return fail(503, { message: UPLOAD_NOT_SAVED, playedAt: undefined });
    }
    if (!campaign) throw error(404, "Campaign not found.");
    const member = campaign.members.some((m) => m.id === userId);
    if (!member) throw error(403, "You are not a member of this campaign.");

    return whileArriving(sessionId, () => receiveTracks(event, campaign, userId, sessionId));
  },
};

async function receiveTracks(
  { request }: RequestEvent,
  campaign: CampaignDetail,
  userId: string,
  sessionId: string,
) {
  const { id: campaignId } = campaign;
  const attempt = randomUUID().slice(0, 8);
  // The form is read part by part and each file streams straight into the
  // audio bucket as it arrives, so a long recording is never held in
  // memory or on disk. The date played comes first, and every file
  // follows its speaker field.

  // When the session was played: the recordings all start then. The
  // browser sends it as an ISO time, from its own time zone.
  let startedAt: Date | null = null;
  const tracks: UploadedTrack[] = [];
  const uploadedKeys: string[] = [];
  let speakerId: string | null = null;
  // The files Libby can't use, each with the reason. They don't cost the others.
  const unused: ((advise: boolean) => string)[] = [];
  let speakerGone = false;
  try {
    for await (const part of multipartParts(request)) {
      if (part.kind === "field") {
        if (part.name === "userId") speakerId = part.value;
        if (part.name === "playedAt") {
          const playedAt = new Date(part.value);
          startedAt = Number.isNaN(playedAt.getTime()) ? null : playedAt;
        }
        continue;
      }
      if (part.name !== "audio") continue;

      const speakerIs = speakerId;
      speakerId = null;
      // The date belongs to all of them, so nothing is stored without it. The
      // rest of the body is still read past, unparsed, so the browser gets
      // the message rather than a dropped connection.
      if (!startedAt) break;
      // A row where no file was chosen.
      if (!part.filename) continue;
      const speaker = campaign.members.find((campaignMember) => campaignMember.id === speakerIs);
      if (!speaker) {
        speakerGone = true;
        unused.push(() => describeGoneSpeaker(part.filename));
        continue;
      }
      const segmentId = `track-${String(tracks.length + 1).padStart(2, "0")}`;
      const audioFile = `${segmentId}${storedExtension(part.filename)}`;
      const objectKey = uploadObjectKey(sessionId, attempt, audioFile);
      uploadedKeys.push(objectKey);
      const problem = await streamToAudioBucket(objectKey, part.stream, part.mimeType);
      if (problem) {
        uploadedKeys.pop();
        unused.push((advise) => describeFileProblem(part.filename, problem, advise));
        continue;
      }
      tracks.push({
        segmentId,
        audioObjectKey: objectKey,
        userId: speaker.id,
        username: speaker.username,
      });
    }
  } catch (err) {
    await discardAudio(uploadedKeys);
    // A refusal hands back the date played, so the form keeps it.
    if (err instanceof MultipartFormError) {
      return fail(400, { message: err.message, playedAt: startedAt?.toISOString() });
    }
    if (isTooLarge(err)) throw err;
    console.error(`[ingest] could not store the recordings of ${sessionId}:`, err);
    return fail(503, { message: UPLOAD_NOT_SAVED, playedAt: startedAt?.toISOString() });
  }

  // A file is only kept once the date played has arrived, so a session
  // with recordings always has its date.
  if (!startedAt)
    return fail(400, { message: "Choose when the session was played.", playedAt: undefined });
  if (tracks.length === 0) {
    const reasons = unused.map((why) => why(true));
    if (speakerGone) reasons.push(CHOOSE_ANOTHER_SPEAKER);
    return fail(400, {
      message: reasons.join(" ") || "Add an audio file and speaker for every recording.",
      playedAt: startedAt.toISOString(),
    });
  }

  // The worker cuts each track into clips at the speech and transcribes them,
  // dated by where they start, so players' lines interleave in the order said.
  const kept = await keepUpload({
    version: 1,
    kind: "tracks",
    sessionId,
    campaignId,
    userId,
    startedAt,
    tracks,
  });
  const leftOut = unused.map((why) => why(false));
  if (kept === "pending") return { pending: { unused: leftOut } };
  if (kept !== "saved") {
    const message = kept === "failed" ? UPLOAD_NOT_SAVED : UPLOAD_UNCERTAIN;
    return fail(503, { message, playedAt: startedAt.toISOString() });
  }
  if (leftOut.length > 0) {
    return { saved: { url: `/campaigns/${campaignId}/sessions/${sessionId}`, unused: leftOut } };
  }
  throw redirect(303, `/campaigns/${campaignId}`);
}
