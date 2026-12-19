import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { APICallError, NoObjectGeneratedError, TypeValidationError, type FlexibleSchema } from "ai";
import { AiConfigurationError, UnrecoverableTaskError } from "./errors.ts";
import { aiServiceAnswered, checkAiService, unreachable } from "./outage.ts";
import { isConnectionFailure, OUTAGE_STATUSES } from "./ai/reachability.ts";
import { classifyTranscriptionFailure } from "./transcription-http.ts";
import { modelLabel, transcriptionEndpoint } from "./ai/models.ts";
import { ALIAS_REFERENCES_SYSTEM } from "./prompts.ts";
import { stripCodeFence } from "./text.ts";
import {
  createRecap,
  createRecapLinks,
  createSessionLedger,
  createTitle,
  createWorldUpdate,
  unresolvedQuests,
  type SessionMaterial,
} from "./record-pipeline.ts";
import { completeObject, completeText } from "./summarization-inference.ts";
import {
  aliasReferencesSchema,
  resolveAiModel,
  formatTranscriptForInference,
  getCampaignCast,
  getPreviousSessionNotes,
  getWorldBeforeSession,
  lastMentioned,
  listWorldCorrections,
  listWorldSessions,
  getWorldState,
  getWorldSummary,
  transcriptTableStats,
  type AiJob,
  type ResolvedAiModel,
  type SegmentForTranscription,
  type CampaignCastMember,
  type RecapLink,
  type RecapSections,
  type SessionLedger,
  type SessionRecap,
  type Transcript,
  type TranscriptSegment,
  type WorldPageSummary,
  type WorldUpdate,
} from "@rainbot/db";

interface WhisperResponse {
  text: string;
  segments: { no_speech_prob: number; avg_logprob?: number }[];
}

const NO_SPEECH_THRESHOLD = 0.6;
const LOGPROB_THRESHOLD = -1;
const JOB_LABELS = {
  recaps: "Recaps and world",
  transcription: "Transcription",
} as const satisfies Partial<Record<AiJob, string>>;

// The model an admin picked for this job and campaign. Without one the work
// waits (see processRun and transcribeOne) rather than spending its retries,
// so picking one on the admin page lets it continue.
async function aiModel(job: keyof typeof JOB_LABELS, campaignId: string): Promise<ResolvedAiModel> {
  const target = await resolveAiModel(job, campaignId);
  if (!target) {
    throw new AiConfigurationError(
      job === "transcription" ? "transcription_no_model" : "recaps_no_model",
      `No model is set for ${JOB_LABELS[job]}. An admin can pick one under Admin › AI providers.`,
    );
  }
  return target;
}

// A recaps model whose provider is not known to be down (see outage.ts), and
// whether it is coming back from an outage, so an answer ends the outage.
async function reachableRecapsModel(
  campaignId: string,
): Promise<{ target: ResolvedAiModel; recovering: boolean }> {
  const target = await aiModel("recaps", campaignId);
  return { target, recovering: await checkAiService(target, "recaps_unreachable") };
}

// The provider sent a response, even if not a useful one.
function providerAnswered(error: unknown): boolean {
  return (
    (APICallError.isInstance(error) && error.statusCode !== undefined) ||
    NoObjectGeneratedError.isInstance(error)
  );
}

// Classifies a failed recaps request, ending an outage the provider is coming
// back from when it answered at all.
async function inferenceFailure(
  error: unknown,
  target: ResolvedAiModel,
  recovering: boolean,
): Promise<unknown> {
  const outage = outageError(error, target);
  if (!outage && recovering && providerAnswered(error)) await aiServiceAnswered(target);
  return outage ?? rejectionError(error) ?? error;
}

// The transcription model for a campaign and the address to send audio to,
// checked before a clip's audio is downloaded so a clip waiting for the
// settings costs a single query.
export async function transcriptionModel(campaignId: string): Promise<TranscriptionTarget> {
  const target = await aiModel("transcription", campaignId);
  let endpoint: string;
  try {
    endpoint = transcriptionEndpoint(target.provider);
  } catch (error) {
    throw new AiConfigurationError(
      "transcription_unsupported",
      `${(error as Error).message}. Pick another transcription provider.`,
      { provider: target.provider.name, model: target.model },
      { cause: error },
    );
  }
  const recovering = await checkAiService(target, "transcription_unreachable");
  return { ...target, endpoint, recovering };
}

export interface TranscriptionTarget extends ResolvedAiModel {
  endpoint: string;
  // The provider is coming back from an outage; an answer ends it.
  recovering?: boolean;
}

function audioMimeType(audioPath: string): string {
  switch (path.extname(audioPath).toLowerCase()) {
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".m4a":
    case ".mp4":
      return "audio/mp4";
    case ".webm":
      return "audio/webm";
    case ".flac":
      return "audio/flac";
    default:
      return "audio/ogg";
  }
}

// ── Transcription ─────────────────────────────────────────────────────────────

export async function transcribeSegment(
  audioPath: string,
  ref: SegmentForTranscription,
  target: TranscriptionTarget,
  signal?: AbortSignal,
): Promise<TranscriptSegment | null> {
  if (!existsSync(audioPath)) {
    throw new UnrecoverableTaskError(`Audio file not found for segment ${ref.segmentId}`);
  }
  const provider = { provider: target.provider.name, model: target.model };
  const endpoint = target.endpoint;
  const form = new FormData();
  // Put the routing field first so OpenAI-compatible proxies can select a
  // backend before consuming the potentially large file part.
  form.append("model", target.model);
  form.append(
    "file",
    new Blob([new Uint8Array(readFileSync(audioPath))], {
      type: audioMimeType(audioPath),
    }),
    path.basename(audioPath),
  );
  form.append("temperature", "0.0");
  form.append("temperature_inc", "0.2");
  form.append("no_speech_thold", String(NO_SPEECH_THRESHOLD));
  form.append("response_format", "verbose_json");

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      body: form,
      headers: target.provider.apiKey
        ? { authorization: `Bearer ${target.provider.apiKey}` }
        : undefined,
      signal,
    });
  } catch (error) {
    if (!signal?.aborted && isConnectionFailure(error)) {
      const cause = error instanceof Error ? (error.cause ?? error) : error;
      throw unreachable(
        "transcription_unreachable",
        target,
        `Couldn't reach the transcription server at ${endpoint} for model ${modelLabel(target)}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        error,
      );
    }
    throw error;
  }
  if (target.recovering && !OUTAGE_STATUSES.has(res.status)) await aiServiceAnswered(target);

  if (!res.ok) {
    const responseBody = (await res.text()).trim();
    const detail = responseBody ? `: ${responseBody}` : "";
    const message = `Transcription server returned ${res.status} ${res.statusText} for model ${modelLabel(target)}${detail}`;
    switch (classifyTranscriptionFailure(res.status, responseBody)) {
      case "unsupported":
        throw new AiConfigurationError("transcription_unsupported", message, provider);
      case "refused":
        throw new AiConfigurationError("transcription_refused", message, provider);
      case "outage":
        throw unreachable("transcription_unreachable", target, message, null);
      case "unrecoverable":
        throw new UnrecoverableTaskError(message);
      case "retry":
        // pg-boss retries with its queue backoff. It cannot delay a single retry
        // by Retry-After, and waiting here would hold the whole transcription batch.
        throw new Error(message);
    }
  }

  const result = (await res.json()) as WhisperResponse;

  // A long imported track contains intentionally silent intervals. Whisper
  // considers a sub-segment silent only when no-speech probability is high and
  // decoded-token confidence is low. no_speech_prob alone can be high for
  // confidently decoded speech.
  const noSpeechProb =
    result.segments.length > 0 ? Math.min(...result.segments.map((s) => s.no_speech_prob)) : 1;
  const hasSpeech = result.segments.some(
    (segment) =>
      segment.no_speech_prob <= NO_SPEECH_THRESHOLD ||
      (segment.avg_logprob !== undefined && segment.avg_logprob >= LOGPROB_THRESHOLD),
  );

  if (!hasSpeech) {
    console.log(
      `[transcribe] skipping segment ${ref.segmentId} (no_speech_prob=${noSpeechProb.toFixed(2)})`,
    );
    return null;
  }

  const text = result.text.trim();
  if (!text) return null;

  const segment: TranscriptSegment = {
    segmentId: ref.segmentId,
    timestamp: ref.timestamp,
    userId: ref.userId,
    username: ref.username,
    text,
    noSpeechProb,
    whisper: result,
  };

  return segment;
}

// Structured completions bound to one campaign's recap model, in the shape
// record-pipeline expects.
function campaignCompleteObject(campaignId: string) {
  return <T>(prompt: string, system: string, schema: FlexibleSchema<T>, name: string) =>
    inferenceCompleteObject(campaignId, prompt, system, schema, name);
}

// ── Post-session pipeline ─────────────────────────────────────────────────────

// A request that got no answer, or a gateway saying the server is down, means
// the provider is out: the work is held rather than retried (see outage.ts).
function outageError(error: unknown, target: ResolvedAiModel): Error | null {
  if (!APICallError.isInstance(error)) return null;
  const down =
    error.statusCode === undefined
      ? isConnectionFailure(error.cause)
      : OUTAGE_STATUSES.has(error.statusCode);
  if (!down) return null;
  return unreachable(
    "recaps_unreachable",
    target,
    `Couldn't reach ${modelLabel(target)}${error.statusCode ? ` (${error.statusCode})` : ""}: ${error.message}`,
    error,
  );
}

function rejectionError(error: unknown): UnrecoverableTaskError | null {
  if (APICallError.isInstance(error) && !error.isRetryable) {
    return new UnrecoverableTaskError(
      `Summarization provider rejected the request${error.statusCode ? ` (${error.statusCode})` : ""}: ${error.message}`,
    );
  }
  return null;
}

const TRUNCATED_MESSAGE =
  "Inference output reached the provider or model output limit and was truncated";

async function inferenceComplete(
  campaignId: string,
  prompt: string,
  system: string,
): Promise<string> {
  const { target, recovering } = await reachableRecapsModel(campaignId);
  try {
    const data = await completeText(target, prompt, system);
    if (recovering) await aiServiceAnswered(target);
    console.log(
      `[inference] ${modelLabel(target)}: ${data.inputTokens ?? "?"} input tokens, ${data.outputTokens ?? "?"} output tokens`,
    );
    if (data.finishReason === "length") throw new UnrecoverableTaskError(TRUNCATED_MESSAGE);
    const content = stripCodeFence(data.content.trim());
    if (!content) throw new Error("Summarization provider returned an empty response");
    return content;
  } catch (error) {
    throw await inferenceFailure(error, target, recovering);
  }
}

function schemaMismatchMessage(
  target: ResolvedAiModel,
  name: string,
  error: NoObjectGeneratedError,
): string {
  // A validation error's message starts with the whole response; the issues
  // that say which fields were wrong are on its cause.
  const cause = TypeValidationError.isInstance(error.cause)
    ? error.cause.cause instanceof Error
      ? error.cause.cause.message
      : error.cause.message
    : error.cause instanceof Error
      ? error.cause.message
      : error.message;
  return `${modelLabel(target)} returned ${name} output that does not match the schema: ${cause.slice(0, 1500)}`;
}

async function inferenceCompleteObject<T>(
  campaignId: string,
  prompt: string,
  system: string,
  schema: FlexibleSchema<T>,
  name: string,
): Promise<T> {
  const { target, recovering } = await reachableRecapsModel(campaignId);
  try {
    const data = await completeObject(target, prompt, system, schema, name);
    if (recovering) await aiServiceAnswered(target);
    console.log(
      `[inference] ${modelLabel(target)} ${name}: ${data.inputTokens ?? "?"} input tokens, ${data.outputTokens ?? "?"} output tokens`,
    );
    return data.object;
  } catch (error) {
    if (recovering && providerAnswered(error)) await aiServiceAnswered(target);
    if (NoObjectGeneratedError.isInstance(error)) {
      if (error.finishReason === "length") throw new UnrecoverableTaskError(TRUNCATED_MESSAGE);
      // The model answered but not in the requested shape. Retrying the same
      // prompt rarely fixes that and repeats a long, costly call.
      throw new UnrecoverableTaskError(schemaMismatchMessage(target, name, error));
    }
    throw await inferenceFailure(error, target, false);
  }
}

interface SessionInferenceInput {
  material: SessionMaterial;
  cast: CampaignCastMember[];
}

async function sessionMaterial(
  transcript: Transcript,
  campaignId: string,
  sessionId: string,
): Promise<SessionInferenceInput> {
  const [cast, previous, world, corrections, sessions, mentioned] = await Promise.all([
    getCampaignCast(campaignId),
    getPreviousSessionNotes(sessionId),
    getWorldBeforeSession(campaignId, sessionId),
    listWorldCorrections(campaignId),
    listWorldSessions(campaignId),
    lastMentioned(campaignId, sessionId),
  ]);
  const position = new Map(sessions.map((session, index) => [session.id, index]));
  const current = position.get(sessionId) ?? sessions.length;
  // A quest stays active while sessions change it or mention it.
  const quests = unresolvedQuests(world, (page) =>
    Math.max(
      0,
      current -
        Math.max(
          position.get(page.revisionSessionId) ?? current,
          position.get(mentioned.get(page.id) ?? "") ?? -1,
        ) -
        1,
    ),
  );
  return {
    material: {
      transcript: formatTranscriptForInference(transcript, cast),
      previous,
      world,
      corrections,
      quests,
    },
    cast,
  };
}

export async function summarize(
  transcript: Transcript,
  campaignId: string,
  sessionId: string,
): Promise<SessionLedger> {
  const { material } = await sessionMaterial(transcript, campaignId, sessionId);
  return createSessionLedger(material, campaignCompleteObject(campaignId));
}

export async function generateTitle(campaignId: string, recapText: string): Promise<string> {
  return createTitle(recapText, (prompt, system) => inferenceComplete(campaignId, prompt, system));
}

export async function recap(
  transcript: Transcript,
  ledger: SessionLedger,
  campaignId: string,
  sessionId: string,
): Promise<{ markdown: string; recap: SessionRecap }> {
  const input = await sessionMaterial(transcript, campaignId, sessionId);
  const { sections, markdown } = await createRecap(
    input.material,
    ledger,
    campaignCompleteObject(campaignId),
  );
  return {
    markdown,
    recap: { version: 1, sections, stats: transcriptTableStats(transcript, input.cast) },
  };
}

// Sessions update the world in order, so the current world is the one the
// previous session left.
export async function updateWorld(
  campaignId: string,
  ledger: SessionLedger,
  recapSections: RecapSections | null,
): Promise<{ update: WorldUpdate; cast: CampaignCastMember[] }> {
  const [cast, world, corrections] = await Promise.all([
    getCampaignCast(campaignId),
    getWorldState(campaignId),
    listWorldCorrections(campaignId),
  ]);
  const update = await createWorldUpdate(
    { world, corrections, cast, ledger, recap: recapSections },
    campaignCompleteObject(campaignId),
  );
  return { update, cast };
}

// Links a recap against the world as its session left it, so later pages and
// later names never appear in an older session.
export async function linkRecap(
  campaignId: string,
  sessionId: string,
  sections: RecapSections,
): Promise<{ links: RecapLink[]; pageIds: Map<string, string> }> {
  const world = await getWorldSummary(campaignId, { throughSession: sessionId });
  const links = await createRecapLinks(
    { world, recap: sections },
    campaignCompleteObject(campaignId),
  );
  return { links, pageIds: new Map(world.map((page) => [page.slug, page.id])) };
}

// Which other names of the given pages are references, by page slug. Only
// names a page really has come back.
export async function findAliasReferences(
  campaignId: string,
  world: WorldPageSummary[],
): Promise<Map<string, string[]>> {
  const named = world.filter((page) => page.content.aliases.length);
  if (!named.length) return new Map();
  const prompt = named
    .map(
      (page) =>
        `- [${page.slug}] ${page.content.name} (${page.kind}): ${page.content.aliases.join(" | ")}`,
    )
    .join("\n");
  const answer = await inferenceCompleteObject(
    campaignId,
    prompt,
    ALIAS_REFERENCES_SYSTEM,
    aliasReferencesSchema,
    "alias_references",
  );
  const result = new Map<string, string[]>();
  for (const entry of answer.pages) {
    const aliases = named.find((page) => page.slug === entry.page)?.content.aliases ?? [];
    const references = entry.references.filter((reference) => aliases.includes(reference));
    if (references.length) result.set(entry.page, references);
  }
  return result;
}
