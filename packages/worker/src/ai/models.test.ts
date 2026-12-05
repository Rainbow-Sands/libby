import { expect, test } from "vitest";
import type { AiProviderConnection, ResolvedAiModel } from "@rainbot/db";
import { languageModel, providerBaseUrl, transcriptionEndpoint } from "./models.ts";

function provider(overrides: Partial<AiProviderConnection>): AiProviderConnection {
  return {
    id: "p1",
    name: "Home GPU",
    kind: "openai-compatible",
    baseUrl: "http://llama-swap:8080/v1/",
    apiKey: null,
    updatedAt: new Date(0),
    ...overrides,
  };
}

function target(overrides: Partial<ResolvedAiModel>): ResolvedAiModel {
  return {
    job: "recaps",
    provider: provider({}),
    model: "qwen3.6-35b-a3b",
    reasoningEffort: null,
    source: "default",
    ...overrides,
  };
}

test("OpenAI-compatible recaps keep the llama.cpp thinking budget and low temperature", () => {
  const settings = languageModel(target({}));
  expect(settings.providerOptions).toEqual({
    compatible: { thinking_budget_tokens: 8192, chat_template_kwargs: { enable_thinking: true } },
  });
  expect(settings.temperature).toBe(0.15);
});

test("an effort on an OpenAI-compatible model becomes a token budget", () => {
  const settings = languageModel(target({ job: "chat", reasoningEffort: "none" }));
  expect(settings.providerOptions).toEqual({
    compatible: { thinking_budget_tokens: 0, chat_template_kwargs: { enable_thinking: false } },
  });
  expect(settings.temperature).toBeUndefined();
});

test("Anthropic effort uses adaptive thinking", () => {
  const anthropic = provider({ id: "p2", kind: "anthropic", baseUrl: null, apiKey: "k" });
  expect(
    languageModel(
      target({ provider: anthropic, model: "claude-sonnet-5-5", reasoningEffort: "high" }),
    ).providerOptions,
  ).toEqual({ anthropic: { thinking: { type: "adaptive" }, effort: "high" } });
  expect(
    languageModel(target({ provider: anthropic, model: "claude-sonnet-5-5" })).providerOptions,
  ).toBeUndefined();
});

test("transcription posts to the provider's OpenAI audio endpoint", () => {
  expect(transcriptionEndpoint(provider({}))).toBe(
    "http://llama-swap:8080/v1/audio/transcriptions",
  );
  expect(() => transcriptionEndpoint(provider({ kind: "anthropic", baseUrl: null }))).toThrow();
});

test("cloud providers fall back to their public base URL", () => {
  expect(providerBaseUrl({ kind: "openai", baseUrl: null })).toBe("https://api.openai.com/v1");
  expect(providerBaseUrl({ kind: "openai-compatible", baseUrl: " " })).toBeUndefined();
});
