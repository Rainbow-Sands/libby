import { error, fail, redirect } from "@sveltejs/kit";
import {
  RECORDING_CONTROLS,
  getCampaignReminder,
  getCampaignSettings,
  listAiAssignmentsForCampaign,
  setCampaignRecordingControl,
  updateCampaignDetails,
  type RecordingControl,
} from "@rainbot/db";
import { cleanName, requireCampaignManager } from "$lib/server/campaign-access";
import { loginHref } from "$lib/login";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ params, locals, url }) => {
  if (!locals.user) {
    throw redirect(303, loginHref(url));
  }
  const [, settings, reminder, aiModels] = await Promise.all([
    requireCampaignManager(params.id, locals.user.id),
    getCampaignSettings(params.id),
    getCampaignReminder(params.id),
    listAiAssignmentsForCampaign(params.id),
  ]);
  if (!settings) throw error(404, "Campaign not found.");

  return {
    campaign: {
      id: settings.id,
      name: settings.name,
      description: settings.description,
      guildName: settings.guildName,
      recordingControl: settings.recordingControl,
    },
    // Read only here: admins set models under Admin › AI providers.
    aiModels: aiModels.map(({ job, providerName, model, overridden }) => ({
      job,
      providerName,
      model,
      overridden,
    })),
    reminderChannel: reminder
      ? (reminder.channelName ?? "the channel where /reminder was run")
      : null,
  };
};

function isRecordingControl(value: unknown): value is RecordingControl {
  return RECORDING_CONTROLS.includes(value as RecordingControl);
}

export const actions: Actions = {
  details: async ({ request, params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to change the campaign.");
    await requireCampaignManager(params.id, locals.user.id);

    const formData = await request.formData();
    const name = cleanName(formData.get("name"), 200);
    const description = String(formData.get("description") ?? "").trim();
    if (!name) return fail(400, { message: "Give the campaign a name of up to 200 characters." });

    await updateCampaignDetails(params.id, { name, description: description || null });
    return { saved: true };
  },
  // Who may start and stop recording with /start, /stop and the Stop
  // recording button in Discord.
  recording: async ({ request, params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to change the campaign.");
    await requireCampaignManager(params.id, locals.user.id);

    const recordingControl = (await request.formData()).get("recordingControl");
    if (!isRecordingControl(recordingControl)) {
      return fail(400, { recordingMessage: "Choose who can start and stop recording." });
    }
    await setCampaignRecordingControl(params.id, recordingControl);
    return { recordingSaved: true };
  },
};
