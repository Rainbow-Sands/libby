import { error, fail, redirect } from "@sveltejs/kit";
import {
  AI_PROVIDER_KINDS,
  createAiProvider,
  deleteAiProvider,
  getAiProvider,
  getAiProviderConnection,
  recordAiProviderCheck,
  updateAiProvider,
  type AiProviderKind,
} from "@rainbot/db";
import { listProviderModels } from "@rainbot/worker/ai";
import { requireAdmin, requireAdminPage } from "$lib/server/admin";
import { checkFailure } from "$lib/server/ai-admin";
import { rememberPassedTest, takePassedTest } from "$lib/server/provider-tests";
import { cleanName } from "$lib/server/campaign-access";
import type { Actions, PageServerLoad } from "./$types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function providerId(id: string): string | null {
  if (id === "new") return null;
  if (!UUID.test(id)) throw error(404, "Provider not found.");
  return id;
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
  await requireAdminPage(locals.user, url);
  const id = providerId(params.id);
  if (!id) return { provider: null };
  const provider = await getAiProvider(id);
  if (!provider) throw error(404, "Provider not found.");
  return { provider };
};

interface ProviderFields {
  name: string | null;
  kind: AiProviderKind;
  baseUrl: string | null;
  apiKey: string;
  removeKey: boolean;
}

function readFields(formData: FormData): ProviderFields | { message: string } {
  const kind = String(formData.get("kind") ?? "") as AiProviderKind;
  if (!AI_PROVIDER_KINDS.includes(kind)) return { message: "Pick a provider type." };
  const rawUrl = String(formData.get("baseUrl") ?? "").trim();
  let baseUrl: string | null = null;
  if (rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { message: "The base URL isn't a valid address." };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { message: "The base URL must start with http:// or https://." };
    }
    baseUrl = rawUrl.replace(/\/+$/, "");
  } else if (kind === "openai-compatible") {
    return { message: "An OpenAI-compatible provider needs its base URL." };
  }
  return {
    name: cleanName(formData.get("name"), 100),
    kind,
    baseUrl,
    apiKey: String(formData.get("apiKey") ?? "").trim(),
    removeKey: formData.get("removeKey") === "on",
  };
}

function modelList(formData: FormData, field: string): string[] {
  const values = formData
    .getAll(field)
    .map((value) => String(value).trim())
    .filter((value) => value && value.length <= 200);
  return [...new Set(values)];
}

// The connection a test or save of these fields uses. A blank key falls back
// to the saved one.
function connectionFor(
  fields: ProviderFields,
  saved: { apiKey: string | null } | null,
): { kind: AiProviderKind; baseUrl: string | null; apiKey: string | null } {
  return {
    kind: fields.kind,
    baseUrl: fields.baseUrl,
    apiKey: fields.removeKey ? null : fields.apiKey || saved?.apiKey || null,
  };
}

function sameConnection(
  saved: { kind: AiProviderKind; baseUrl: string | null; apiKey: string | null },
  connection: { kind: AiProviderKind; baseUrl: string | null; apiKey: string | null },
): boolean {
  return (
    saved.kind === connection.kind &&
    saved.baseUrl === connection.baseUrl &&
    saved.apiKey === connection.apiKey
  );
}

// Drizzle wraps the driver's error in `cause`.
function isUniqueViolation(failure: unknown): boolean {
  const thrown = failure as { code?: string; cause?: { code?: string } } | null;
  return thrown?.code === "23505" || thrown?.cause?.code === "23505";
}

export const actions: Actions = {
  // Lists the provider's models with the details typed so far. A blank key
  // falls back to the saved one.
  test: async ({ params, request, locals }) => {
    const adminId = await requireAdmin(locals.user);
    const id = providerId(params.id);
    const fields = readFields(await request.formData());
    if ("message" in fields) return fail(400, { testError: fields.message });
    const saved = id ? await getAiProviderConnection(id) : null;
    const connection = connectionFor(fields, saved);
    try {
      const models = await listProviderModels(connection);
      const checkedAt = new Date();
      if (saved && sameConnection(saved, connection)) {
        await recordAiProviderCheck(saved.id, { models }, checkedAt);
      }
      // Saving these exact details next records this test, at the time it ran.
      rememberPassedTest(`${adminId}:${params.id}`, connection, { checkedAt, models });
      return { models };
    } catch (failure) {
      // A failed test outranks an earlier pass of the same details.
      takePassedTest(`${adminId}:${params.id}`, connection);
      return fail(400, { testError: checkFailure(failure) });
    }
  },

  save: async ({ params, request, locals }) => {
    const adminId = await requireAdmin(locals.user);
    const id = providerId(params.id);
    const formData = await request.formData();
    const fields = readFields(formData);
    if ("message" in fields) return fail(400, { message: fields.message });
    if (!fields.name)
      return fail(400, { message: "Give the provider a name of up to 100 characters." });
    // Read before saving, while a blank key still means the saved one.
    const saved = id ? await getAiProviderConnection(id) : null;
    const connection = connectionFor(fields, saved);
    // This admin passed a connection test with exactly these details on this
    // page; record it, as of when it ran, rather than showing "Not tested".
    const testScope = `${adminId}:${params.id}`;
    const passed = takePassedTest(testScope, connection);

    const input = {
      name: fields.name,
      kind: fields.kind,
      baseUrl: fields.baseUrl,
      // Only a key that differs from the saved one is a change; retyping the
      // same key keeps the provider's tested status.
      apiKey: fields.removeKey
        ? null
        : fields.apiKey && fields.apiKey !== saved?.apiKey
          ? fields.apiKey
          : undefined,
      discoveredModels: modelList(formData, "discoveredModels"),
      enabledModels: modelList(formData, "enabledModels"),
    };
    let savedId = id;
    try {
      if (id) {
        // A change to the kind, base URL or key clears the last check unless
        // the passed test is of the new details.
        if (!(await updateAiProvider(id, input, passed))) throw error(404, "Provider not found.");
      } else {
        savedId = await createAiProvider(input);
      }
    } catch (failure) {
      // Nothing was saved, so the test still counts for the next save.
      if (passed) rememberPassedTest(testScope, connection, passed);
      if (isUniqueViolation(failure)) {
        return fail(400, { message: "Another provider already has that name." });
      }
      throw failure;
    }
    if (!id && savedId && passed) {
      await recordAiProviderCheck(savedId, { models: passed.models }, passed.checkedAt);
    }
    throw redirect(303, "/admin/ai");
  },

  delete: async ({ params, locals }) => {
    await requireAdmin(locals.user);
    const id = providerId(params.id);
    if (!id) throw redirect(303, "/admin/ai");
    const result = await deleteAiProvider(id);
    if (result === "in-use") {
      return fail(400, {
        message:
          "A default or a campaign override still uses this provider. Pick another model there first.",
      });
    }
    throw redirect(303, "/admin/ai");
  },
};
