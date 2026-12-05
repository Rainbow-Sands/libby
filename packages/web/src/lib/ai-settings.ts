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
