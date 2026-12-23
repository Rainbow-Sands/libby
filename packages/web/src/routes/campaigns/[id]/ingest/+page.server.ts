import { error, fail, redirect } from "@sveltejs/kit";
import {
  createTrackUploadSession,
  getCampaignAccess,
  getCampaignDetail,
  getCampaignDmState,
  type UploadedTrack,
} from "@rainbot/db";
import { audioObjectKey, getAudioStorage } from "@rainbot/storage";
import { randomUUID } from "node:crypto";
import { describeFileProblem } from "$lib/audio-file";
import {
  MultipartFormError,
  multipartParts,
  storedExtension,
  streamToAudioBucket,
} from "$lib/server/audio-upload";
import { CHOOSE_ANOTHER_SPEAKER, describeGoneSpeaker } from "$lib/upload-result";
import type { Actions, PageServerLoad } from "./$types";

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
    // The upload is kept, and written up once billing is active.
    waits: dmState !== null && !dmState.canRun,
    trialRemaining: dmState?.onTrial ? dmState.trial.remaining : null,
  };
};

export const actions: Actions = {
  default: async ({ request, params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to ingest audio.");

    const campaign = await getCampaignDetail(params.id);
    if (!campaign) throw error(404, "Campaign not found.");
    const member = campaign.members.some((m) => m.id === locals.user!.id);
    if (!member) throw error(403, "You are not a member of this campaign.");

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

        const userId = speakerId;
        speakerId = null;
        // The date belongs to all of them, so nothing is stored without it. The
        // rest of the body is still read past, unparsed, so the browser gets
        // the message rather than a dropped connection.
        if (!startedAt) break;
        // A row where no file was chosen.
        if (!part.filename) continue;
        const speaker = campaign.members.find((campaignMember) => campaignMember.id === userId);
        if (!speaker) {
          speakerGone = true;
          unused.push(() => describeGoneSpeaker(part.filename));
          continue;
        }
        const segmentId = `track-${String(tracks.length + 1).padStart(2, "0")}`;
        const audioFile = `${segmentId}${storedExtension(part.filename)}`;
        const objectKey = audioObjectKey(sessionId, segmentId, audioFile);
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
      await removeUploads(uploadedKeys);
      // A refusal hands back the date played, so the form keeps it.
      if (err instanceof MultipartFormError) {
        return fail(400, { message: err.message, playedAt: startedAt?.toISOString() });
      }
      throw err;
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

    if (unused.length > 0) {
      const url = `/campaigns/${params.id}/sessions/${sessionId}`;
      return { saved: { url, unused: unused.map((why) => why(false)) } };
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
