import { error, fail, redirect } from "@sveltejs/kit";
import {
  getCampaignAccess,
  getCampaignDetail,
  getCampaignVoices,
  getSessionDetail,
  getSessionSpeakers,
  matchVoice,
  saveSpeakerAssignments,
  startSpeakerReaggregation,
  wouldWaitForBilling,
  type SpeakerChoice,
} from "@rainbot/db";
import { loginHref } from "$lib/login";
import { cleanName } from "$lib/server/campaign-access";
import type { Actions, PageServerLoad } from "./$types";

// Who's who is for the people at the table: any member of the campaign, and
// site admins, who can see every campaign.
async function requireMember(campaignId: string, sessionId: string, userId: string) {
  const [access, session] = await Promise.all([
    getCampaignAccess(campaignId, userId),
    getSessionDetail(sessionId),
  ]);
  if (!access.canAccess) throw error(403, "Only the people in this campaign can name its voices.");
  if (!session || session.campaignId !== campaignId) {
    throw error(404, "Libby can't find that session in this campaign.");
  }
  return session;
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
  if (!locals.user) throw redirect(303, loginHref(url));
  await requireMember(params.id, params.sessionId, locals.user.id);
  const [speakers, campaign, voices, waits] = await Promise.all([
    getSessionSpeakers(params.sessionId),
    getCampaignDetail(params.id),
    getCampaignVoices(params.id, params.sessionId),
    // Only for what the page says about the recap.
    wouldWaitForBilling(params.sessionId).catch((cause: unknown) => {
      console.error(`Could not read billing for session ${params.sessionId}:`, cause);
      return false;
    }),
  ]);
  if (!speakers || !campaign) {
    throw error(
      404,
      "This session was recorded a file per player, so there are no voices to name.",
    );
  }

  const usernames = new Map(campaign.members.map((member) => [member.id, member.username]));
  return {
    campaign: { id: campaign.id, name: campaign.name, members: campaign.members },
    sessionId: params.sessionId,
    status: speakers.status,
    confirmed: speakers.confirmedAt !== null,
    waits,
    speakers: speakers.speakers.map(({ embedding, ...speaker }) => {
      // Remembered voices only prefill a speaker nobody has named yet.
      const match = matchVoice(embedding, voices);
      return {
        ...speaker,
        suggestion:
          match && usernames.has(match.userId)
            ? {
                userId: match.userId,
                username: usernames.get(match.userId)!,
                score: Math.round(match.score * 100),
              }
            : null,
      };
    }),
  };
};

function readChoices(form: FormData): SpeakerChoice[] | null {
  const choices: SpeakerChoice[] = [];
  for (const [key, value] of form) {
    if (!key.startsWith("choice:") || typeof value !== "string") continue;
    const label = key.slice("choice:".length);
    if (value === "ignore") choices.push({ label, kind: "ignore" });
    else if (value === "guest") {
      const name = cleanName(form.get(`guest:${label}`), 100);
      choices.push(name ? { label, kind: "guest", name } : { label, kind: "unset" });
    } else if (value.startsWith("member:")) {
      choices.push({ label, kind: "member", userId: value.slice("member:".length) });
    } else if (value === "") choices.push({ label, kind: "unset" });
    else return null;
  }
  return choices;
}

async function save(
  params: { id: string; sessionId: string },
  locals: App.Locals,
  request: Request,
  url: URL,
  confirm: boolean,
) {
  if (!locals.user) throw redirect(303, loginHref(url));
  await requireMember(params.id, params.sessionId, locals.user.id);
  const [campaign, formData] = await Promise.all([
    getCampaignDetail(params.id),
    request.formData(),
  ]);
  const choices = readChoices(formData);
  const members = new Set(campaign?.members.map((member) => member.id));
  if (
    !choices ||
    choices.some((choice) => choice.kind === "member" && !members.has(choice.userId))
  ) {
    return fail(400, {
      message:
        "Libby can only file each voice under someone in this campaign, a guest, or not part of the game.",
    });
  }

  const result = await saveSpeakerAssignments(params.sessionId, choices, confirm);
  if (result.status === "not-found") {
    throw error(
      404,
      "This session was recorded a file per player, so there are no voices to name.",
    );
  }
  if (result.status === "incomplete") {
    return fail(400, {
      message: "Libby needs a name for every voice before she writes the recap.",
    });
  }
  if (result.status === "saved") return { saved: true };

  // The session already went through the pipeline, so its transcript and
  // recap are written again with the new names.
  if (!result.runId) {
    const session = await getSessionDetail(params.sessionId);
    if (session?.transcriptArtifact && !(await startSpeakerReaggregation(params.sessionId))) {
      return fail(409, {
        message:
          "Libby is still working on this session. Your names are saved; confirm again once she finishes and she'll rewrite it.",
      });
    }
  }
  throw redirect(303, `/campaigns/${params.id}/sessions/${params.sessionId}`);
}

export const actions: Actions = {
  save: ({ params, locals, request, url }) => save(params, locals, request, url, false),
  confirm: ({ params, locals, request, url }) => save(params, locals, request, url, true),
};
