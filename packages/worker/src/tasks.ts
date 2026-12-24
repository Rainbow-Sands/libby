import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { APICallError, NoObjectGeneratedError, TypeValidationError, type FlexibleSchema } from "ai";
import {
  AiConfigurationError,
  ContextOverflowError,
  TranscriptionServerError,
  UnrecoverableTaskError,
} from "./errors.ts";
import { contextOverflow } from "./context-overflow.ts";
import {
  aiServiceAnswered as outageAnswered,
  checkAiService,
  tooSlow,
  unreachable,
} from "./outage.ts";
import { busyAnswered, checkBusy, providerRejected } from "./busy.ts";
import { isConnectionFailure, OUTAGE_STATUSES } from "./ai/reachability.ts";
import { answeredThenStalled, fetchWithTimeout, isSlowResponse } from "./ai/http.ts";
import { oggOpusSeconds } from "./clip-length.ts";
import { classifyTranscriptionFailure } from "./transcription-http.ts";
import { modelLabel, transcriptionEndpoint } from "./ai/models.ts";
import { ALIAS_REFERENCES_SYSTEM } from "./prompts.ts";
import { stripCodeFence } from "./text.ts";
import { quoteSource } from "./quotes.ts";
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
  aiHeldJob,
  aliasReferencesSchema,
  resolveAiModel,
  transcriptionTimeoutSeconds,
  formatTranscriptForInference,
  getCampaignTable,
  getPreviousSessionNotes,
  listEarlierSessionTitles,
  getWorldBeforeSession,
  lastMentioned,
  listWorldCorrections,
  listWorldSessions,
  getWorldState,
  getWorldSummary,
  transcriptTableStats,
  type AiHeldJob,
  type AiJob,
  type ResolvedAiModel,
  type SegmentForTranscription,
  characterCast,
  type CampaignCastMember,
  type TableSpeaker,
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
  // Some servers send only the text.
  segments?: { no_speech_prob: number; avg_logprob?: number }[] | null;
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

// What a request learned before it was sent: whether its provider is coming
// back from an outage (see outage.ts) or has a busy row (see busy.ts), so an
// answer ends either, and when it was sent, since answers to requests sent
// before the provider became busy do not end it (busy.ts).
export interface ServiceCheck {
  // The job the request is for: outages and busy periods are kept per job.
  job: AiHeldJob;
  recovering: boolean;
  busy: boolean;
  sentAt: Date;
}

// Checks the provider before a request: throws a hold while it is down or
// busy, and otherwise says what an answer should clear.
async function checkService(
  target: ResolvedAiModel,
  reason: "recaps_unreachable" | "transcription_unreachable",
): Promise<ServiceCheck> {
  const recovering = await checkAiService(target, reason);
  const busy = await checkBusy(target, reason);
  return { job: aiHeldJob(reason), recovering, busy, sentAt: new Date() };
}

// The provider answered a request sent after `check` with this status
// (undefined for a success): an outage it was coming back from is over, and
// so is a busy period, unless the answer was another 429.
async function aiServiceAnswered(
  target: ResolvedAiModel,
  check: ServiceCheck,
  status?: number,
): Promise<void> {
  if (check.recovering) await outageAnswered(target, check.job);
  if (check.busy && status !== 429) await busyAnswered(target, check.job, check.sentAt);
}

// A recaps model whose provider is not known to be down or busy, and what an
// answer to the request should clear.
async function reachableRecapsModel(
  campaignId: string,
): Promise<{ target: ResolvedAiModel; check: ServiceCheck }> {
  const target = await aiModel("recaps", campaignId);
  return { target, check: await checkService(target, "recaps_unreachable") };
}

// The status the provider answered with, if it answered at all; 200 for an
// answer that did not match the schema.
function answeredStatus(error: unknown): number | undefined {
  if (APICallError.isInstance(error)) return error.statusCode;
  if (NoObjectGeneratedError.isInstance(error)) return 200;
  return undefined;
}

// Classifies a failed recaps request, ending an outage the provider is coming
// back from, or a busy period, when it answered at all.
async function inferenceFailure(
  error: unknown,
  target: ResolvedAiModel,
  check: ServiceCheck | null,
): Promise<unknown> {
  // Too big for the model's context: no wait or retry fixes that, whatever
  // the status (a proxy may relay it as a 503) and whether it came as an
  // HTTP error or inside the stream. The provider did answer.
  const overflow = contextOverflowError(error, target);
  const outage = overflow ? null : outageError(error, target);
  // A stream that stalled after its headers was still an answer.
  const status = answeredStatus(error) ?? (answeredThenStalled(error) ? 200 : undefined);
  if (!outage && check && status !== undefined) await aiServiceAnswered(target, check, status);
  if (overflow) return overflow;
  if (outage) return outage;
  // Connected, but no headers, or a gap in the stream, longer than the
  // timeout: the provider is working, only slowly. Held, not an attempt.
  if (isSlowResponse(error)) {
    return tooSlow("recaps_busy", target, `${modelLabel(target)} was slow to answer`, error);
  }
  if (APICallError.isInstance(error) && error.statusCode === 429) {
    const busy = await providerRejected(
      target,
      "recaps_unreachable",
      `${modelLabel(target)} is busy (429): ${error.message}`,
      {
        retryAfter: error.responseHeaders?.["retry-after"],
        body: error.responseBody,
        sentAt: check?.sentAt,
      },
      error,
    );
    if (busy) return busy;
  }
  return rejectionError(error) ?? error;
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
  // A clip held for a busy provider waits before it downloads its audio; one
  // that may go takes its turn just before the audio is sent
  // (transcribeSegment).
  const recovering = await checkAiService(target, "transcription_unreachable");
  await checkBusy(target, "transcription_unreachable", { onlyIfHeld: true });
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

  // A clip waits a few minutes plus its own length, not background work's
  // half hour: most are seconds long and come from a session still being
  // recorded, so a whisper server that takes the request and never answers
  // should make the clip a gap in minutes (transcriptionTimeoutSeconds).
  const timeoutSeconds = transcriptionTimeoutSeconds(await oggOpusSeconds(audioPath));
  const check: ServiceCheck = {
    job: "transcription",
    recovering: target.recovering ?? false,
    busy: await checkBusy(target, "transcription_unreachable"),
    sentAt: new Date(),
  };
  const slow = (error: unknown) =>
    !signal?.aborted && isSlowResponse(error)
      ? tooSlow(
          "transcription_busy",
          target,
          `The transcription server at ${endpoint} was slow to answer for model ${modelLabel(target)}`,
          error,
          timeoutSeconds,
        )
      : error;
  let res: Response;
  try {
    res = await fetchWithTimeout(timeoutSeconds * 1000)(endpoint, {
      method: "POST",
      body: form,
      headers: target.provider.apiKey
        ? { authorization: `Bearer ${target.provider.apiKey}` }
        : undefined,
      signal,
    });
  } catch (error) {
    if (!signal?.aborted && isSlowResponse(error)) throw slow(error);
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
  if (!OUTAGE_STATUSES.has(res.status)) {
    await aiServiceAnswered(target, check, res.ok ? undefined : res.status);
  }

  if (!res.ok) {
    const responseBody = (await res.text().catch((error) => Promise.reject(slow(error)))).trim();
    const detail = responseBody ? `: ${responseBody}` : "";
    const message = `Transcription server returned ${res.status} ${res.statusText} for model ${modelLabel(target)}${detail}`;
    switch (classifyTranscriptionFailure(res.status, responseBody)) {
      case "unsupported":
        throw new AiConfigurationError("transcription_unsupported", message, provider);
      case "refused":
        throw new AiConfigurationError("transcription_refused", message, provider);
      case "outage":
        throw unreachable("transcription_unreachable", target, message, null);
      case "busy": {
        // Held when the server has been busy for more than one request, or
        // said when to come back; a lone 429 is an ordinary retry (busy.ts).
        const busy = await providerRejected(target, "transcription_unreachable", message, {
          retryAfter: res.headers.get("retry-after"),
          body: responseBody,
          sentAt: check.sentAt,
        });
        if (busy) throw busy;
        throw new TranscriptionServerError(res.status, message);
      }
      case "unrecoverable":
        throw new UnrecoverableTaskError(message);
      case "retry":
        // pg-boss retries with its queue backoff.
        throw new TranscriptionServerError(res.status, message);
    }
  }

  const result = (await res
    .json()
    .catch((error) => Promise.reject(slow(error)))) as WhisperResponse;

  // A long imported track contains intentionally silent intervals. Whisper
  // considers a sub-segment silent only when no-speech probability is high and
  // decoded-token confidence is low. no_speech_prob alone can be high for
  // confidently decoded speech. With no segments to judge by, the text counts.
  const segments = result.segments ?? [];
  const text = result.text.trim();
  const noSpeechProb =
    segments.length > 0 ? Math.min(...segments.map((s) => s.no_speech_prob)) : text ? 0 : 1;
  const hasSpeech =
    segments.length === 0
      ? text !== ""
      : segments.some(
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

function contextOverflowError(
  error: unknown,
  target: ResolvedAiModel,
): ContextOverflowError | null {
  const overflow = contextOverflow(error);
  if (!overflow) return null;
  const status = APICallError.isInstance(error) && error.statusCode ? ` (${error.statusCode})` : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : JSON.stringify(error);
  return new ContextOverflowError(modelLabel(target), overflow, `${status}: ${message}`);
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
  const { target, check } = await reachableRecapsModel(campaignId);
  try {
    const data = await completeText(target, prompt, system);
    await aiServiceAnswered(target, check);
    console.log(
      `[inference] ${modelLabel(target)}: ${data.inputTokens ?? "?"} input tokens, ${data.outputTokens ?? "?"} output tokens`,
    );
    if (data.finishReason === "length") throw new UnrecoverableTaskError(TRUNCATED_MESSAGE);
    const content = stripCodeFence(data.content.trim());
    if (!content) throw new Error("Summarization provider returned an empty response");
    return content;
  } catch (error) {
    throw await inferenceFailure(error, target, check);
  }
}

function schemaMismatch(
  target: ResolvedAiModel,
  name: string,
  error: NoObjectGeneratedError,
): UnrecoverableTaskError {
  // A validation error's message starts with the whole response; the issues
  // that say which fields were wrong are on its cause.
  const issues =
    TypeValidationError.isInstance(error.cause) && error.cause.cause instanceof Error
      ? error.cause.cause.message
      : null;
  const cause = issues ?? (error.cause instanceof Error ? error.cause.message : error.message);
  const what = `${modelLabel(target)} returned ${name} output that does not match the schema`;
  return new UnrecoverableTaskError(
    `${what}: ${cause.slice(0, 1500)}`,
    // The answer itself is for admins only.
    issues ? undefined : `${what}. The start of it is in the technical details`,
  );
}

async function inferenceCompleteObject<T>(
  campaignId: string,
  prompt: string,
  system: string,
  schema: FlexibleSchema<T>,
  name: string,
): Promise<T> {
  const { target, check } = await reachableRecapsModel(campaignId);
  try {
    const data = await completeObject(target, prompt, system, schema, name);
    await aiServiceAnswered(target, check);
    console.log(
      `[inference] ${modelLabel(target)} ${name}: ${data.inputTokens ?? "?"} input tokens, ${data.outputTokens ?? "?"} output tokens`,
    );
    return data.object;
  } catch (error) {
    if (NoObjectGeneratedError.isInstance(error)) {
      await aiServiceAnswered(target, check);
      if (error.finishReason === "length") throw new UnrecoverableTaskError(TRUNCATED_MESSAGE);
      // The model answered but not in the requested shape. Retrying the same
      // prompt rarely fixes that and repeats a long, costly call.
      throw schemaMismatch(target, name, error);
    }
    throw await inferenceFailure(error, target, check);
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
  const [table, previous, world, corrections, sessions, mentioned] = await Promise.all([
    getCampaignTable(campaignId),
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
      transcript: formatTranscriptForInference(transcript, table),
      previous,
      world,
      corrections,
      quests,
      quoteSource: quoteSource(transcript, table),
    },
    // For the recap's table stats, which are also where a later regeneration
    // finds the character of someone who has since left.
    cast: characterCast(table, { former: true }),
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

export async function generateTitle(
  campaignId: string,
  sessionId: string,
  recapText: string,
): Promise<string> {
  const earlierTitles = await listEarlierSessionTitles(sessionId);
  return createTitle(recapText, earlierTitles, (prompt, system) =>
    inferenceComplete(campaignId, prompt, system),
  );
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
    (line, level) =>
      (level === "warn" ? console.warn : console.log)(`[recap] session ${sessionId}: ${line}`),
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
  speakers: TableSpeaker[],
): Promise<{ update: WorldUpdate; cast: CampaignCastMember[] }> {
  const [table, world, corrections] = await Promise.all([
    getCampaignTable(campaignId),
    getWorldState(campaignId),
    listWorldCorrections(campaignId),
  ]);
  const update = await createWorldUpdate(
    { world, corrections, table, speakers, ledger, recap: recapSections },
    campaignCompleteObject(campaignId),
  );
  return { update, cast: characterCast(table) };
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
