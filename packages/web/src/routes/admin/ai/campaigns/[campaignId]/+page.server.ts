import { error, fail, redirect } from "@sveltejs/kit";
import {
  AI_JOBS,
  getCampaignName,
  listAiAssignments,
  listAiProviders,
  setAiAssignments,
} from "@rainbot/db";
import { AI_JOB_LABELS } from "$lib/ai-settings";
import { requireAdmin, requireAdminPage } from "$lib/server/admin";
import { isAiJob, parseAssignments } from "$lib/server/ai-admin";
import type { Actions, PageServerLoad } from "./$types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function campaignName(campaignId: string): Promise<string> {
  const name = UUID.test(campaignId) ? await getCampaignName(campaignId) : null;
  if (!name) throw error(404, "Campaign not found.");
  return name;
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
  await requireAdminPage(locals.user, url);
  const [name, providers, assignments] = await Promise.all([
    campaignName(params.campaignId),
    listAiProviders(),
    listAiAssignments(),
  ]);
  return {
    campaign: { id: params.campaignId, name },
    providers: providers.map(({ discoveredModels: _discovered, ...provider }) => provider),
    defaults: assignments.filter((assignment) => assignment.campaignId === null),
    overrides: assignments.filter((assignment) => assignment.campaignId === params.campaignId),
  };
};

export const actions: Actions = {
  save: async ({ params, request, locals }) => {
    const userId = await requireAdmin(locals.user);
    const [formData, providers] = await Promise.all([
      request.formData(),
      listAiProviders(),
      campaignName(params.campaignId),
    ]);
    const jobs = formData.getAll("override").filter(isAiJob);
    const parsed = parseAssignments(
      formData,
      AI_JOBS.filter((job) => jobs.includes(job)),
      providers,
    );
    if ("message" in parsed) return fail(400, { message: parsed.message });
    const unset = jobs.find(
      (job) => !parsed.assignments.some((assignment) => assignment.job === job),
    );
    if (unset) return fail(400, { message: `${AI_JOB_LABELS[unset].name}: pick a model.` });
    await setAiAssignments(params.campaignId, parsed.assignments, userId);
    throw redirect(303, "/admin/ai");
  },

  remove: async ({ params, locals }) => {
    const userId = await requireAdmin(locals.user);
    await campaignName(params.campaignId);
    await setAiAssignments(params.campaignId, [], userId);
    throw redirect(303, "/admin/ai");
  },
};
