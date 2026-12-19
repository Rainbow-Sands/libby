import { fail, redirect } from "@sveltejs/kit";
import {
  AI_JOBS,
  getAiProviderConnection,
  listAiAssignments,
  listAiOutages,
  listAiProviders,
  listAiSettingsWaits,
  listCampaigns,
  recordAiProviderCheck,
  setAiAssignments,
  type AiAssignment,
} from "@rainbot/db";
import { listProviderModels } from "@rainbot/worker/ai";
import { requireAdmin, requireAdminPage } from "$lib/server/admin";
import { checkFailure, parseAssignments } from "$lib/server/ai-admin";
import { describeAiOutages } from "$lib/server/ai-outages";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  await requireAdminPage(locals.user, url);
  const [providers, assignments, campaigns, outages, waits] = await Promise.all([
    listAiProviders(),
    listAiAssignments(),
    listCampaigns(),
    listAiOutages(),
    listAiSettingsWaits(),
  ]);

  const defaults = assignments.filter((assignment) => assignment.campaignId === null);
  const overrides = new Map<string, { id: string; name: string; jobs: AiAssignment[] }>();
  for (const assignment of assignments) {
    if (!assignment.campaignId) continue;
    const entry = overrides.get(assignment.campaignId) ?? {
      id: assignment.campaignId,
      name: assignment.campaignName ?? "Untitled campaign",
      jobs: [],
    };
    entry.jobs.push(assignment);
    overrides.set(assignment.campaignId, entry);
  }

  return {
    providers: providers.map(({ discoveredModels: _discovered, ...provider }) => provider),
    defaults,
    overrides: [...overrides.values()],
    campaigns: campaigns.filter((campaign) => !overrides.has(campaign.id)),
    outages: describeAiOutages(outages, assignments, waits),
  };
};

export const actions: Actions = {
  test: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const providerId = String((await request.formData()).get("providerId") ?? "");
    const provider = await getAiProviderConnection(providerId);
    if (!provider) return fail(404, { testMessage: "That provider no longer exists.", providerId });
    try {
      const models = await listProviderModels(provider);
      await recordAiProviderCheck(provider.id, { models });
      return { tested: provider.id };
    } catch (error) {
      await recordAiProviderCheck(provider.id, { error: checkFailure(error) });
      return { tested: provider.id };
    }
  },

  defaults: async ({ request, locals }) => {
    const userId = await requireAdmin(locals.user);
    const [formData, providers] = await Promise.all([request.formData(), listAiProviders()]);
    const parsed = parseAssignments(formData, AI_JOBS, providers);
    if ("message" in parsed) return fail(400, { defaultsMessage: parsed.message });
    await setAiAssignments(null, parsed.assignments, userId);
    return { defaultsSaved: true };
  },

  override: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const campaignId = String((await request.formData()).get("campaignId") ?? "");
    if (!campaignId) return fail(400, { overrideMessage: "Choose a campaign." });
    throw redirect(303, `/admin/ai/campaigns/${encodeURIComponent(campaignId)}`);
  },
};
