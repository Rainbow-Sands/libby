import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveAiModel, type ResolvedAiModel } from "@rainbot/db";
import { modelLabel, speakerEmbeddingEndpoints } from "./ai/models.ts";
import { OUTAGE_STATUSES } from "./ai/reachability.ts";
import { busyAnswered, checkBusy, providerRejected } from "./busy.ts";
import { isDatabaseAway } from "./database-outage.ts";
import { AiServiceUnavailableError } from "./errors.ts";

// Voice memory, which is optional: the "speaker_embedding" model turns a few
// seconds of one voice into a vector, so Who's who can suggest the member
// whose voice it matched in earlier sessions. It is audio.cpp's speaker task
// (a ReDimNet or WeSpeaker GGUF) on its /v1/tasks/run route. Without a model,
// or when the request fails, a voice simply has no embedding and is named by
// hand; nothing waits for it beyond a short, bounded wait for a busy provider.

export interface SpeakerEmbeddingTarget extends ResolvedAiModel {
  endpoints: string[];
}

export async function speakerEmbeddingModel(
  campaignId: string,
): Promise<SpeakerEmbeddingTarget | null> {
  const target = await resolveAiModel("speaker_embedding", campaignId);
  if (!target) return null;
  const endpoints = speakerEmbeddingEndpoints(target.provider);
  if (endpoints.length === 0) {
    console.warn(
      `[speakers] ${modelLabel(target)} can't make speaker embeddings: ` +
        "voice memory needs an OpenAI-compatible provider running audio.cpp",
    );
    return null;
  }
  return { ...target, endpoints };
}

interface TaskArtifact {
  id?: unknown;
  kind?: unknown;
  payload?: unknown;
}

// The vector in an audio.cpp task result: the speaker_embedding artifact's
// payload, base64 of little-endian float32 values.
export function embeddingFromTaskResult(result: unknown): number[] | null {
  if (!result || typeof result !== "object") return null;
  const artifacts = (result as { artifacts?: unknown }).artifacts;
  if (!Array.isArray(artifacts)) return null;
  const artifact = (artifacts as TaskArtifact[]).find(
    (item) => item?.kind === "speaker_embedding" || item?.id === "speaker_embedding",
  );
  if (typeof artifact?.payload !== "string") return null;
  const bytes = Buffer.from(artifact.payload.replace(/^data:[^,]*,/, ""), "base64");
  if (bytes.length === 0 || bytes.length % 4 !== 0) return null;
  const vector = Array.from({ length: bytes.length / 4 }, (_, index) =>
    bytes.readFloatLE(index * 4),
  );
  return vector.every(Number.isFinite) ? vector : null;
}

// How long one session's voice memory may wait in all for a busy provider
// before the rest of its voices are left to be named by hand. Detection holds
// its job meanwhile; voice memory is optional, so it never re-runs detection.
export const VOICE_MEMORY_BUSY_SECONDS = 180;
// A lone 429 (a strike, not yet a busy provider) is tried again after this.
const STRIKE_RETRY_SECONDS = 15;
// Voice memory runs within speaker detection's work, so it shares detection's
// busy row for its provider ("diarization"); this names the hold, which never
// leaves embedVoice.
const BUSY_KEY = "diarization_unreachable";

export interface VoiceMemoryBudget {
  // Waiting for a busy provider stops at this time (epoch milliseconds).
  until: number;
}

export function voiceMemoryBudget(now = Date.now()): VoiceMemoryBudget {
  return { until: now + VOICE_MEMORY_BUSY_SECONDS * 1000 };
}

// The embedding of one voice from a 16 kHz mono WAV of it alone (audio.cpp's
// encoders take 0.125 to 30 seconds), or null when it can't be had. A busy
// provider (429s, see busy.ts) is honoured like everywhere else: the request
// waits its turn, and its 429s count towards the provider's busy period, but
// only within the budget.
export async function embedVoice(
  wavPath: string,
  target: SpeakerEmbeddingTarget,
  signal?: AbortSignal,
  budget: VoiceMemoryBudget = voiceMemoryBudget(),
): Promise<number[] | null> {
  const body = JSON.stringify({
    model: target.model,
    request: { audio_base64: (await readFile(wavPath)).toString("base64") },
  });
  const label = modelLabel(target);
  // Waits out a turn if the budget allows it.
  const waitTurn = async (seconds: number): Promise<boolean> => {
    if (Date.now() + seconds * 1000 > budget.until) return false;
    await sleep(seconds * 1000, undefined, { signal });
    return true;
  };
  let index = 0;
  while (index < target.endpoints.length) {
    const endpoint = target.endpoints[index]!;
    let busy: boolean;
    try {
      busy = await checkBusy(target, BUSY_KEY);
    } catch (error) {
      if (error instanceof AiServiceUnavailableError && (await waitTurn(error.delaySeconds ?? 1))) {
        continue;
      }
      // Without the database nothing is known of the provider: the job goes back
      // with what was heard so far, and the voices are asked for again.
      if (await isDatabaseAway(error)) throw error;
      console.warn(`[speakers] voice memory (${label}) stayed busy; naming is left to members`);
      return null;
    }
    const sentAt = new Date();
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          ...(target.provider.apiKey ? { authorization: `Bearer ${target.provider.apiKey}` } : {}),
        },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
          : AbortSignal.timeout(60_000),
      });
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(`[speakers] couldn't reach ${endpoint} for voice memory (${label}):`, error);
      return null;
    }
    if (busy && response.status !== 429 && !OUTAGE_STATUSES.has(response.status)) {
      await busyAnswered(target, "diarization", sentAt);
    }
    // Not this route: try llama-swap's.
    if (response.status === 404 && index < target.endpoints.length - 1) {
      await response.body?.cancel();
      index++;
      continue;
    }
    if (response.status === 429) {
      const detail = (await response.text()).trim().slice(0, 300);
      const hold = await providerRejected(target, BUSY_KEY, `${label} is busy (429): ${detail}`, {
        retryAfter: response.headers.get("retry-after"),
        body: detail,
        sentAt,
      });
      if (await waitTurn(hold?.delaySeconds ?? STRIKE_RETRY_SECONDS)) continue;
      console.warn(`[speakers] voice memory (${label}) stayed busy; naming is left to members`);
      return null;
    }
    if (!response.ok) {
      const detail = (await response.text()).trim().slice(0, 300);
      console.warn(`[speakers] voice memory (${label}) answered ${response.status}: ${detail}`);
      return null;
    }
    const vector = embeddingFromTaskResult(await response.json().catch(() => null));
    if (!vector) console.warn(`[speakers] voice memory (${label}) sent no speaker embedding`);
    return vector;
  }
  return null;
}
