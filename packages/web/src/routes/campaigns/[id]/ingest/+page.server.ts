import { error, fail, redirect } from "@sveltejs/kit";
import { getCampaignAccess, getCampaignDetail } from "@rainbot/db";
import { audioObjectKey, getAudioStorage } from "@rainbot/storage";
import {
  audioMimeType,
  beginSessionShutdown,
  completeUploadedAudioSegment,
  finishSessionShutdown,
  registerAudioSegment,
  startRecordingSession,
} from "@rainbot/worker";
import { randomUUID } from "node:crypto";
import { audioExtension, multipartParts, streamToAudioBucket } from "$lib/server/audio-upload";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ params, locals }) => {
  if (!locals.user) throw redirect(303, "/");

  const [access, campaign] = await Promise.all([
    getCampaignAccess(params.id, locals.user.id),
    getCampaignDetail(params.id),
  ]);
  if (!access.isMember) throw error(403, "You are not a member of this campaign.");
  if (!campaign) throw error(404, "Campaign not found.");

  return { campaign };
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
    // memory or on disk. Every file follows its speaker field.
    const sessionId = `manual-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const timestamp = new Date().toISOString();
    const segments: {
      segmentId: string;
      audioFile: string;
      timestamp: string;
      userId: string;
      username: string;
    }[] = [];
    const uploadedKeys: string[] = [];
    let speakerId: string | null = null;
    let problem: string | null = null;
    try {
      for await (const part of multipartParts(request)) {
        if (part.kind === "field") {
          if (part.name === "userId") speakerId = part.value;
          continue;
        }
        if (part.name !== "audio" || problem) continue;

        const userId = speakerId;
        speakerId = null;
        const extension = audioExtension(part.filename);
        const speaker = campaign.members.find((campaignMember) => campaignMember.id === userId);
        if (!part.filename || userId === null) {
          problem = "Every recording must include a non-empty audio file and speaker.";
          continue;
        }
        if (!extension) {
          problem = `${part.filename} is not a supported audio format.`;
          continue;
        }
        if (!speaker) {
          problem = "Each recording's speaker must belong to this campaign.";
          continue;
        }

        const segmentId = `${segments.length}-${randomUUID()}`;
        const audioFile = `clips/${segmentId}${extension}`;
        const objectKey = audioObjectKey(sessionId, segmentId, audioFile);
        uploadedKeys.push(objectKey);
        const bytes = await streamToAudioBucket(objectKey, part.stream, audioMimeType(audioFile));
        if (bytes === 0) {
          problem = "Every recording must include a non-empty audio file and speaker.";
          continue;
        }
        segments.push({ segmentId, audioFile, timestamp, userId, username: speaker.username });
      }
    } catch (err) {
      await removeUploads(uploadedKeys);
      throw err;
    }

    if (problem || segments.length === 0) {
      await removeUploads(uploadedKeys);
      return fail(400, {
        message: problem ?? "Add an audio file and speaker for every recording.",
      });
    }

    const runId = await startRecordingSession({
      id: sessionId,
      channelId: "manual",
      campaignId: params.id,
      source: "tracks",
      sessionDir: "",
    });

    await Promise.all(segments.map((segment) => registerAudioSegment(sessionId, runId, segment)));
    await beginSessionShutdown(sessionId, runId);
    const results = await Promise.allSettled(
      segments.map((segment) =>
        // The audio is already stored, so only a database outage can fail
        // this; a short retry budget keeps the request from hanging on one.
        completeUploadedAudioSegment(sessionId, runId, segment, { retryDelaysMs: [1_000, 2_000] }),
      ),
    );
    await finishSessionShutdown(sessionId, runId);
    // A clip that failed is a gap in the transcript, and the session goes on
    // without it; only a session with nothing saved fails.
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed && results.every((result) => result.status === "rejected")) {
      throw failed.reason;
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
