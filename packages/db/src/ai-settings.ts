import { and, asc, eq, isNull, notInArray, or, sql } from "drizzle-orm";
import { db } from "./client.ts";
import type { AiJob, AiProviderKind, AiReasoningEffort } from "./domain.ts";
import { aiModelAssignments, aiProviders, campaigns } from "./schema.ts";
import { decryptSecret, encryptSecret, secretHint } from "./secrets.ts";

// What the admin page sees of a provider. The key itself never leaves the
// server; only whether one is saved and its last characters.
export interface AiProviderSummary {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string | null;
  hasApiKey: boolean;
  apiKeyHint: string | null;
  discoveredModels: string[];
  enabledModels: string[];
  checkedAt: Date | null;
  checkError: string | null;
  updatedAt: Date;
}

const providerSummaryColumns = {
  id: aiProviders.id,
  name: aiProviders.name,
  kind: aiProviders.kind,
  baseUrl: aiProviders.baseUrl,
  hasApiKey: sql<boolean>`${aiProviders.apiKeyCiphertext} is not null`,
  apiKeyHint: aiProviders.apiKeyHint,
  discoveredModels: aiProviders.discoveredModels,
  enabledModels: aiProviders.enabledModels,
  checkedAt: aiProviders.checkedAt,
  checkError: aiProviders.checkError,
  updatedAt: aiProviders.updatedAt,
};

export async function listAiProviders(): Promise<AiProviderSummary[]> {
  return db.select(providerSummaryColumns).from(aiProviders).orderBy(asc(aiProviders.name));
}

export async function getAiProvider(id: string): Promise<AiProviderSummary | null> {
  const [row] = await db
    .select(providerSummaryColumns)
    .from(aiProviders)
    .where(eq(aiProviders.id, id))
    .limit(1);
  return row ?? null;
}

// The connection details the server needs to call a provider, key decrypted.
export interface AiProviderConnection {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string | null;
  apiKey: string | null;
  updatedAt: Date;
}

function connection(row: {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string | null;
  apiKeyCiphertext: string | null;
  updatedAt: Date;
}): AiProviderConnection {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.baseUrl,
    apiKey: row.apiKeyCiphertext ? decryptSecret(row.apiKeyCiphertext) : null,
    updatedAt: row.updatedAt,
  };
}

const connectionColumns = {
  id: aiProviders.id,
  name: aiProviders.name,
  kind: aiProviders.kind,
  baseUrl: aiProviders.baseUrl,
  apiKeyCiphertext: aiProviders.apiKeyCiphertext,
  updatedAt: aiProviders.updatedAt,
};

export async function getAiProviderConnection(id: string): Promise<AiProviderConnection | null> {
  const [row] = await db
    .select(connectionColumns)
    .from(aiProviders)
    .where(eq(aiProviders.id, id))
    .limit(1);
  return row ? connection(row) : null;
}

export interface AiProviderInput {
  name: string;
  kind: AiProviderKind;
  baseUrl: string | null;
  // undefined keeps the saved key, null removes it, a string replaces it.
  apiKey?: string | null;
  discoveredModels: string[];
  enabledModels: string[];
}

function keyColumns(apiKey: string | null | undefined) {
  if (apiKey === undefined) return {};
  if (apiKey === null) return { apiKeyCiphertext: null, apiKeyHint: null };
  return { apiKeyCiphertext: encryptSecret(apiKey), apiKeyHint: secretHint(apiKey) };
}

export async function createAiProvider(input: AiProviderInput): Promise<string> {
  const [row] = await db
    .insert(aiProviders)
    .values({
      name: input.name,
      kind: input.kind,
      baseUrl: input.baseUrl,
      discoveredModels: input.discoveredModels,
      enabledModels: input.enabledModels,
      ...keyColumns(input.apiKey),
    })
    .returning({ id: aiProviders.id });
  return row!.id;
}

// A connection test that passed with exactly the details being saved.
export interface AiProviderPassedTest {
  checkedAt: Date;
  models: string[];
}

// Saves a provider in one statement. When the save changes its kind, base URL
// or key, the last check was of other details, so it is cleared and the
// provider shows as not tested, unless `passedTest` vouches for the new ones.
// A save that leaves the connection alone keeps the last check. Pass a key
// only when it differs from the saved one: any key given counts as a change.
export async function updateAiProvider(
  id: string,
  input: AiProviderInput,
  passedTest: AiProviderPassedTest | null = null,
): Promise<boolean> {
  const connectionChanged = sql`(${aiProviders.kind} is distinct from ${input.kind}
    or ${aiProviders.baseUrl} is distinct from ${input.baseUrl}
    or ${keyChanged(input.apiKey)})`;
  const check = passedTest
    ? {
        checkedAt: passedTest.checkedAt,
        checkError: null,
        discoveredModels: passedTest.models,
      }
    : {
        checkedAt: sql`case when ${connectionChanged} then null else ${aiProviders.checkedAt} end`,
        checkError: sql`case when ${connectionChanged} then null else ${aiProviders.checkError} end`,
      };
  const updated = await db
    .update(aiProviders)
    .set({
      name: input.name,
      kind: input.kind,
      baseUrl: input.baseUrl,
      discoveredModels: input.discoveredModels,
      enabledModels: input.enabledModels,
      ...keyColumns(input.apiKey),
      ...check,
      updatedAt: new Date(),
    })
    .where(eq(aiProviders.id, id))
    .returning({ id: aiProviders.id });
  return updated.length > 0;
}

// Whether saving `apiKey` changes the saved key; the SET reads the old row.
function keyChanged(apiKey: string | null | undefined) {
  if (apiKey === undefined) return sql`false`;
  if (apiKey === null) return sql`${aiProviders.apiKeyCiphertext} is not null`;
  return sql`true`;
}

// Records the result of a connection test. A successful test replaces the
// discovered model list; enabled models are left as the admin chose them.
// `checkedAt` is when the test ran, which defaults to now.
export async function recordAiProviderCheck(
  id: string,
  result: { models: string[] } | { error: string },
  checkedAt: Date = new Date(),
): Promise<void> {
  await db
    .update(aiProviders)
    .set(
      "models" in result
        ? { checkedAt, checkError: null, discoveredModels: result.models }
        : { checkedAt, checkError: result.error },
    )
    .where(eq(aiProviders.id, id));
}

// Refused while a default or an override still uses the provider.
export async function deleteAiProvider(id: string): Promise<"deleted" | "in-use" | "missing"> {
  const [row] = await db.execute<{ deleted: boolean; in_use: boolean }>(sql`
    with used as (
      select 1 from ${aiModelAssignments} where ${aiModelAssignments.providerId} = ${id} limit 1
    ), removed as (
      delete from ${aiProviders}
      where ${aiProviders.id} = ${id} and not exists (select 1 from used)
      returning 1
    )
    select exists (select 1 from removed) as deleted, exists (select 1 from used) as in_use
  `);
  if (row?.deleted) return "deleted";
  return row?.in_use ? "in-use" : "missing";
}

export interface AiAssignment {
  campaignId: string | null;
  campaignName: string | null;
  job: AiJob;
  providerId: string;
  providerName: string;
  providerKind: AiProviderKind;
  model: string;
  reasoningEffort: AiReasoningEffort | null;
  updatedAt: Date;
}

// Every default and every campaign override, defaults first.
export async function listAiAssignments(): Promise<AiAssignment[]> {
  return db
    .select({
      campaignId: aiModelAssignments.campaignId,
      campaignName: campaigns.name,
      job: aiModelAssignments.job,
      providerId: aiModelAssignments.providerId,
      providerName: aiProviders.name,
      providerKind: aiProviders.kind,
      model: aiModelAssignments.model,
      reasoningEffort: aiModelAssignments.reasoningEffort,
      updatedAt: aiModelAssignments.updatedAt,
    })
    .from(aiModelAssignments)
    .innerJoin(aiProviders, eq(aiProviders.id, aiModelAssignments.providerId))
    .leftJoin(campaigns, eq(campaigns.id, aiModelAssignments.campaignId))
    .orderBy(sql`${campaigns.name} nulls first`, aiModelAssignments.job);
}

// What a campaign uses for each job: its override, else the default.
export async function listAiAssignmentsForCampaign(
  campaignId: string,
): Promise<(AiAssignment & { overridden: boolean })[]> {
  const rows = await db
    .select({
      campaignId: aiModelAssignments.campaignId,
      job: aiModelAssignments.job,
      providerId: aiModelAssignments.providerId,
      providerName: aiProviders.name,
      providerKind: aiProviders.kind,
      model: aiModelAssignments.model,
      reasoningEffort: aiModelAssignments.reasoningEffort,
      updatedAt: aiModelAssignments.updatedAt,
    })
    .from(aiModelAssignments)
    .innerJoin(aiProviders, eq(aiProviders.id, aiModelAssignments.providerId))
    .where(
      or(isNull(aiModelAssignments.campaignId), eq(aiModelAssignments.campaignId, campaignId)),
    );
  const byJob = new Map<AiJob, AiAssignment & { overridden: boolean }>();
  for (const row of rows) {
    const overridden = row.campaignId !== null;
    if (!overridden && byJob.has(row.job)) continue;
    byJob.set(row.job, { ...row, campaignName: null, overridden });
  }
  return [...byJob.values()];
}

export interface AiAssignmentInput {
  job: AiJob;
  providerId: string;
  model: string;
  reasoningEffort: AiReasoningEffort | null;
}

// Replaces the defaults (campaignId null) or one campaign's overrides with the
// given jobs, in one statement per change. Jobs left out are cleared.
export async function setAiAssignments(
  campaignId: string | null,
  assignments: AiAssignmentInput[],
  userId: string,
): Promise<void> {
  const scope = campaignId
    ? eq(aiModelAssignments.campaignId, campaignId)
    : isNull(aiModelAssignments.campaignId);
  const jobs = assignments.map((assignment) => assignment.job);
  await db.transaction(async (tx) => {
    await tx
      .delete(aiModelAssignments)
      .where(jobs.length ? and(scope, notInArray(aiModelAssignments.job, jobs)) : scope);
    if (!assignments.length) return;
    await tx
      .insert(aiModelAssignments)
      .values(
        assignments.map((assignment) => ({
          campaignId,
          ...assignment,
          updatedByUserId: userId,
        })),
      )
      .onConflictDoUpdate({
        target: [aiModelAssignments.campaignId, aiModelAssignments.job],
        set: {
          providerId: sql`excluded.provider_id`,
          model: sql`excluded.model`,
          reasoningEffort: sql`excluded.reasoning_effort`,
          updatedByUserId: sql`excluded.updated_by_user_id`,
          updatedAt: new Date(),
        },
      });
  });
}

// The model, provider and key a job should use, or null when neither the
// campaign nor the defaults set one.
export interface ResolvedAiModel {
  job: AiJob;
  provider: AiProviderConnection;
  model: string;
  reasoningEffort: AiReasoningEffort | null;
  source: "campaign" | "default";
}

export async function resolveAiModel(
  job: AiJob,
  campaignId: string | null,
): Promise<ResolvedAiModel | null> {
  const [row] = await db
    .select({
      ...connectionColumns,
      campaignId: aiModelAssignments.campaignId,
      model: aiModelAssignments.model,
      reasoningEffort: aiModelAssignments.reasoningEffort,
    })
    .from(aiModelAssignments)
    .innerJoin(aiProviders, eq(aiProviders.id, aiModelAssignments.providerId))
    .where(
      and(
        eq(aiModelAssignments.job, job),
        campaignId
          ? or(isNull(aiModelAssignments.campaignId), eq(aiModelAssignments.campaignId, campaignId))
          : isNull(aiModelAssignments.campaignId),
      ),
    )
    .orderBy(sql`${aiModelAssignments.campaignId} nulls last`)
    .limit(1);
  if (!row) return null;
  return {
    job,
    provider: connection(row),
    model: row.model,
    reasoningEffort: row.reasoningEffort,
    source: row.campaignId ? "campaign" : "default",
  };
}
