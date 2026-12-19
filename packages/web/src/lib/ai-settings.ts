import type { AiJob, AiProviderKind, AiReasoningEffort } from "@rainbot/db";

// Labels and choices for the admin page's AI settings. Free of server imports.

export const AI_JOB_ORDER: AiJob[] = ["recaps", "chat", "transcription"];

export const AI_JOB_LABELS: Record<AiJob, { name: string; detail: string }> = {
  recaps: {
    name: "Recaps and world",
    detail: "Session ledger, recap, title, world wiki updates, recap links",
  },
  chat: { name: "Ask Libby", detail: "Questions and corrections in the side pane" },
  transcription: {
    name: "Transcription",
    detail: "Every voice clip. Needs an OpenAI-compatible provider with audio transcription.",
  },
};

export const AI_PROVIDER_KIND_LABELS: Record<AiProviderKind, { name: string; detail: string }> = {
  anthropic: { name: "Anthropic", detail: "Claude models" },
  openai: { name: "OpenAI", detail: "GPT models" },
  "openai-compatible": {
    name: "OpenAI-compatible",
    detail: "llama-swap, llama.cpp, vLLM, Ollama, OpenRouter…",
  },
};

// Anthropic has no "minimal" effort.
export function effortsFor(kind: AiProviderKind): AiReasoningEffort[] {
  const all: AiReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  return kind === "anthropic" ? all.filter((effort) => effort !== "minimal") : all;
}

export function effortLabel(effort: AiReasoningEffort | null): string {
  return effort ? `Effort: ${effort}` : "Thinking: default";
}

// Transcription posts to the OpenAI audio endpoint, which Anthropic lacks.
export function providerFitsJob(kind: AiProviderKind, job: AiJob): boolean {
  return job !== "transcription" || kind !== "anthropic";
}

// What a model ID says it does, going by the names providers commonly use.
// "text" covers chat and completion models, and anything we can't place.
export type AiModelKind = "text" | "speech-to-text" | "embedding" | "other";

const MODEL_KIND_PATTERNS: [AiModelKind, RegExp][] = [
  ["speech-to-text", /whisper|transcri|parakeet|canary|\bstt\b|speech to text|\basr\b/i],
  ["embedding", /embed|\bbge\b|\be5\b|\bgte\b|minilm|mpnet|colbert|rerank/i],
  // Image, video and voice generators, and moderation classifiers.
  [
    "other",
    new RegExp(
      [
        // Images
        String.raw`\bimage\b|\bimagen\b|dall e|stable diffusion|\bsdxl\b|\bsd\s?[123]`,
        String.raw`flux|midjourney|ideogram|recraft|seedream|\bhidream\b|playground v`,
        // Video
        String.raw`\bvideo\b|\bsora\b|\bveo\b|\bkling\b|seedance|\bwan\s?\d|\bltxv?\b`,
        String.raw`cogvideo|\bmochi\b|\bhailuo\b|\bpika\b|\brunway\b|\bgen\s?[34]\b`,
        // Voice and music
        String.raw`\btts\b|text to speech|kokoro|\bxtts\b|orpheus|\bbark\b|parler|cosyvoice`,
        String.raw`fish speech|\bstyletts|\bf5\b|chatterbox|\bdia\b|\bcsm\b|\bzonos\b`,
        String.raw`elevenlabs|musicgen|\blyria\b|stable audio|\bsuno\b|\budio\b`,
        // Moderation
        "moderation",
      ].join("|"),
      "i",
    ),
  ],
];

export function modelKind(model: string): AiModelKind {
  // Treat separators as word breaks so "qwen3-embedding-4b" and "bge_m3" match.
  const words = model.replace(/[-_./:]+/g, " ");
  for (const [kind, pattern] of MODEL_KIND_PATTERNS) if (pattern.test(words)) return kind;
  return "text";
}

// Whether a model looks right for a job. Transcription needs a speech-to-text
// model; the other jobs need a text model.
export function modelFitsJob(model: string, job: AiJob): boolean {
  const kind = modelKind(model);
  return job === "transcription" ? kind === "speech-to-text" : kind === "text";
}

// Finishes "<model> looks like …".
export const MODEL_KIND_LABELS: Record<AiModelKind, string> = {
  text: "a text model",
  "speech-to-text": "a speech-to-text model",
  embedding: "an embedding model",
  other: "an image, video, voice or moderation model",
};
