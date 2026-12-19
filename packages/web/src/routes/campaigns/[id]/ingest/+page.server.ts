import { error, fail, redirect } from "@sveltejs/kit";
import {
  createTrackUploadSession,
  getCampaignAccess,
  getCampaignDetail,
  getCampaignDmState,
  type UploadedTrack,
} from "@rainbot/db";
import { audioObjectKey, getAudioStorage } from "@rainbot/storage";
import { audioMimeType } from "@rainbot/worker";
import { randomUUID } from "node:crypto";
import {
  audioExtension,
  MultipartFormError,
  multipartParts,
  streamToAudioBucket,
} from "$lib/server/audio-upload";
import { CAMPAIGN_PAUSED_UPLOAD } from "$lib/billing";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ params, locals }) => {
  if (!locals.user) throw redirect(303, "/");

  const [access, campaign, dmState] = await Promise.all([
    getCampaignAccess(params.id, locals.user.id),
    getCampaignDetail(params.id),
    getCampaignDmState(params.id),
  ]);
  if (!access.isMember) throw error(403, "You are not a member of this campaign.");
  if (!campaign) throw error(404, "Campaign not found.");

  return {
    campaign,
    paused: !dmState.canRun && !access.isAdmin,
    trialRemaining: dmState.onTrial ? dmState.trial.remaining : null,
  };
};

export const actions: Actions = {
  default: async ({ request, params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to ingest audio.");

    const campaign = await getCampaignDetail(params.id);
    if (!campaign) throw error(404, "Campaign not found.");
    const member = campaign.members.some((m) => m.id === locals.user!.id);
    if (!member) throw error(403, "You are not a member of this campaign.");
    const [dmState, access] = await Promise.all([
      getCampaignDmState(params.id),
      getCampaignAccess(params.id, locals.user.id),
    ]);
    if (!dmState.canRun && !access.isAdmin)
      return fail(403, {
        message: CAMPAIGN_PAUSED_UPLOAD,
        playedAt: undefined as string | undefined,
      });

    // The form is read part by part and each file streams straight into the
    // audio bucket as it arrives, so a long recording is never held in
    // memory or on disk. The date played comes first, and every file
    // follows its speaker field.
    const sessionId = `manual-${Date.now()}-${randomUUID().slice(0, 8)}`;
    // When the session was played: the recordings all start then. The
    // browser sends it as an ISO time, from its own time zone.
    let startedAt: Date | null = null;
    const tracks: UploadedTrack[] = [];
    const uploadedKeys: string[] = [];
    let speakerId: string | null = null;
    let problem: string | null = null;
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

        const userId = speakerId;
        speakerId = null;
        const extension = audioExtension(part.filename);
        const speaker = campaign.members.find((campaignMember) => campaignMember.id === userId);
        if (!startedAt) {
          problem = "Choose when the session was played.";
        } else if (!part.filename || userId === null) {
          problem = "Every recording must include a non-empty audio file and speaker.";
        } else if (!extension) {
          problem = `${part.filename} is not a supported audio format.`;
        } else if (!speaker) {
          problem = "Each recording's speaker must belong to this campaign.";
        } else {
          const segmentId = `track-${String(tracks.length + 1).padStart(2, "0")}`;
          const audioFile = `${segmentId}${extension}`;
          const objectKey = audioObjectKey(sessionId, segmentId, audioFile);
          uploadedKeys.push(objectKey);
          const bytes = await streamToAudioBucket(objectKey, part.stream, audioMimeType(audioFile));
          if (bytes === 0) {
            problem = "Every recording must include a non-empty audio file and speaker.";
          } else {
            tracks.push({
              segmentId,
              audioObjectKey: objectKey,
              userId,
              username: speaker.username,
            });
          }
        }
        // Libby stops parsing and storing at the first problem. The rest of
        // the body is still read past, unparsed, so the browser gets the
        // message rather than a dropped connection.
        if (problem) break;
      }
    } catch (err) {
      await removeUploads(uploadedKeys);
      // A refusal hands back the date played, so the form keeps it.
      if (err instanceof MultipartFormError) {
        return fail(400, { message: err.message, playedAt: startedAt?.toISOString() });
      }
      throw err;
    }

    // A file is only kept once the date played has arrived, so a session
    // with recordings always has its date.
    if (problem || tracks.length === 0 || !startedAt) {
      await removeUploads(uploadedKeys);
      return fail(400, {
        message: problem ?? "Add an audio file and speaker for every recording.",
        playedAt: startedAt?.toISOString(),
      });
    }

    try {
      // The worker cuts each track into clips at the speech and transcribes
      // them, dated by where they start, so players' lines interleave in the
      // order they were said.
      await createTrackUploadSession({
        id: sessionId,
        campaignId: params.id,
        startedAt,
        tracks,
      });
    } catch (err) {
      // Nothing refers to the stored tracks without the session.
      await removeUploads(uploadedKeys);
      throw err;
    }

    throw redirect(303, `/campaigns/${params.id}`);
  },
};

// Files from a form Libby turned down are not kept.
async function removeUploads(objectKeys: string[]): Promise<void> {
  if (objectKeys.length === 0) return;
  await getAudioStorage()
    .deleteObjects(objectKeys)
    .catch((err: unknown) => console.error("[ingest] could not remove uploaded audio:", err));
}
