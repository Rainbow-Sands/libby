import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { SharedV4ProviderOptions as ProviderOptions } from "@ai-sdk/provider";
import {
  aiRequestTimeoutSeconds,
  type AiJob,
  type AiProviderConnection,
  type AiProviderKind,
  type AiReasoningEffort,
  type ResolvedAiModel,
} from "@rainbot/db";
import type { LanguageModel } from "ai";
import { aiFetch } from "./http.ts";

// Builds AI SDK models from the providers and models admins configure. Every
// provider kind maps onto one AI SDK provider package; "openai-compatible"
// covers llama-swap, llama.cpp, vLLM, Ollama, OpenRouter and the like.

export const DEFAULT_BASE_URLS: Partial<Record<AiProviderKind, string>> = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
};

// The provider name of OpenAI-compatible models, which keys their
// providerOptions.
const COMPATIBLE = "compatible";

export function providerBaseUrl(provider: Pick<AiProviderConnection, "kind" | "baseUrl">) {
  const configured = provider.baseUrl?.trim().replace(/\/+$/, "");
  return configured || DEFAULT_BASE_URLS[provider.kind];
}

type ModelFactory = (model: string) => LanguageModel;

// One SDK provider per saved provider version and timeout, so a changed key
// or address takes effect on the next request without restarting. Ask Libby
// waits less than background work for a slow answer (aiRequestTimeoutSeconds).
const factories = new Map<string, ModelFactory>();

function modelFactory(provider: AiProviderConnection, job: AiJob): ModelFactory {
  const version = `${provider.id}:${provider.updatedAt.getTime()}:`;
  const kind = job === "chat" ? "chat" : "background";
  const key = `${version}${kind}:${aiRequestTimeoutSeconds(kind)}`;
  const cached = factories.get(key);
  if (cached) return cached;
  const fetch = aiFetch(kind);

  for (const existing of factories.keys()) {
    if (existing.startsWith(`${provider.id}:`) && !existing.startsWith(version)) {
      factories.delete(existing);
    }
  }

  const apiKey = provider.apiKey ?? undefined;
  const baseURL = providerBaseUrl(provider);
  let factory: ModelFactory;
  switch (provider.kind) {
    case "anthropic":
      factory = createAnthropic({ apiKey, baseURL, fetch });
      break;
    case "openai":
      factory = createOpenAI({ apiKey, baseURL, fetch });
      break;
    case "openai-compatible": {
      if (!baseURL) throw new Error(`Provider ${provider.name} has no base URL`);
      factory = createOpenAICompatible({
        name: COMPATIBLE,
        baseURL,
        apiKey,
        fetch,
        includeUsage: true,
        // Sends the JSON schema as response_format. llama.cpp, vLLM, and
        // llama-swap all accept json_schema; without this the SDK drops it.
        supportsStructuredOutputs: true,
      });
      break;
    }
  }
  factories.set(key, factory);
  return factory;
}

// llama.cpp takes a token budget rather than an effort level. -1 is unlimited.
export const THINKING_BUDGETS: Record<AiReasoningEffort, number> = {
  none: 0,
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: -1,
};

// Budgets used when an OpenAI-compatible job leaves thinking at its default.
const DEFAULT_THINKING_BUDGETS: Record<AiJob, number> = {
  recaps: 8192,
  chat: 2048,
  transcription: 0,
  diarization: 0,
  speaker_embedding: 0,
};

function providerOptions(target: ResolvedAiModel): ProviderOptions | undefined {
  const effort = target.reasoningEffort;
  switch (target.provider.kind) {
    case "anthropic":
      if (!effort) return undefined;
      if (effort === "none") return { anthropic: { thinking: { type: "disabled" } } };
      // Anthropic has no "minimal"; low is the nearest.
      return {
        anthropic: {
          thinking: { type: "adaptive" },
          effort: effort === "minimal" ? "low" : effort,
        },
      };
    case "openai":
      return effort ? { openai: { reasoningEffort: effort } } : undefined;
    case "openai-compatible": {
      const budget = effort ? THINKING_BUDGETS[effort] : DEFAULT_THINKING_BUDGETS[target.job];
      return {
        [COMPATIBLE]: {
          thinking_budget_tokens: budget,
          chat_template_kwargs: { enable_thinking: budget !== 0 },
        },
      };
    }
  }
}

export interface LanguageModelSettings {
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  temperature?: number;
}

export function languageModel(target: ResolvedAiModel): LanguageModelSettings {
  if (
    target.job === "transcription" ||
    target.job === "diarization" ||
    target.job === "speaker_embedding"
  ) {
    throw new Error("Audio models are not language models");
  }
  return {
    model: modelFactory(target.provider, target.job)(target.model),
    providerOptions: providerOptions(target),
    // Local models wander at their default temperature; recaps stay factual.
    temperature:
      target.provider.kind === "openai-compatible" && target.job === "recaps" ? 0.15 : undefined,
  };
}

// The OpenAI audio transcription endpoint of a provider. Anthropic has none.
export function transcriptionEndpoint(provider: AiProviderConnection): string {
  const baseURL = providerBaseUrl(provider);
  if (provider.kind === "anthropic" || !baseURL) {
    throw new Error(`Provider ${provider.name} can't transcribe audio`);
  }
  return `${baseURL}/audio/transcriptions`;
}

// Where speaker detection sends a recording, in the order they are tried
// (a 404 or 405 moves on to the next):
// 1. <base URL>/batches/transcriptions, audio.cpp's batch route, which
//    answers a diarization model with speaker turns. This is the one to use
//    with a base URL that already points at one model, such as llama-swap's
//    http://llama-swap:8080/upstream/nemotron-3-diar/v1.
// 2. The same route through llama-swap's passthrough for the model, when the
//    base URL is llama-swap's own /v1. llama-swap routes only the OpenAI
//    routes itself, and its OpenAI route refuses an answer with no text.
// 3. <base URL>/audio/transcriptions, for OpenAI-style servers that answer
//    with diarized_json, and audio.cpp's streaming diarization models.
export function diarizationEndpoints(provider: AiProviderConnection, model: string): string[] {
  const baseURL = providerBaseUrl(provider);
  if (provider.kind === "anthropic" || !baseURL) {
    throw new Error(`Provider ${provider.name} can't find speakers in audio`);
  }
  const endpoints = [`${baseURL}/batches/transcriptions`];
  const url = new URL(baseURL);
  const prefix = url.pathname.replace(/\/v1$/, "");
  if (prefix !== url.pathname && !prefix.includes("/upstream/")) {
    endpoints.push(
      `${url.origin}${prefix}/upstream/${encodeURIComponent(model)}/v1/batches/transcriptions`,
    );
  }
  endpoints.push(`${baseURL}/audio/transcriptions`);
  return endpoints;
}

// What the outage probe asks when speaker detection can't reach its server.
export function diarizationEndpoint(provider: AiProviderConnection): string {
  return diarizationEndpoints(provider, "")[0]!;
}

// Where a voice goes to become a speaker embedding: audio.cpp's generic task
// route. Served directly it is <base URL>/tasks/run; llama-swap serves it
// under /audioapi beside its /v1, so both are tried, in that order.
export function speakerEmbeddingEndpoints(provider: AiProviderConnection): string[] {
  const baseURL = providerBaseUrl(provider);
  if (provider.kind !== "openai-compatible" || !baseURL) return [];
  const direct = `${baseURL}/tasks/run`;
  const url = new URL(baseURL);
  const prefix = url.pathname.replace(/\/v1$/, "");
  if (prefix === url.pathname) return [direct];
  return [direct, `${url.origin}${prefix}/audioapi/v1/tasks/run`];
}

// A short label for logs and errors, such as "Home GPU/qwen3.6-35b-a3b".
export function modelLabel(target: ResolvedAiModel): string {
  return `${target.provider.name}/${target.model}`;
}
