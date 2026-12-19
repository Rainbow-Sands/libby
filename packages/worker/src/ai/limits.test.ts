import { afterEach, expect, test, vi } from "vitest";
import type { AiProviderConnection, ResolvedAiModel } from "@rainbot/db";
import { discoverModelLimits } from "./discovery.ts";
import { resolveInferenceLimits } from "./limits.ts";
import { knownModelLimits, reasoningTokens } from "./models.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function provider(overrides: Partial<AiProviderConnection> = {}): AiProviderConnection {
  return {
    id: `p-${Math.random()}`,
    name: "Home GPU",
    kind: "openai-compatible",
    baseUrl: "http://llama-swap:8080/v1",
    apiKey: null,
    updatedAt: new Date(0),
    ...overrides,
  };
}

function target(overrides: Partial<ResolvedAiModel> = {}): ResolvedAiModel {
  return {
    job: "recaps",
    provider: provider(),
    model: "qwen4-35b-a3b",
    reasoningEffort: null,
    source: "default",
    ...overrides,
  };
}

// Answers each URL with its JSON body, or 404.
function serve(routes: Record<string, unknown>) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    seen.push(String(url));
    const body = routes[String(url)];
    return body === undefined
      ? new Response("not found", { status: 404, statusText: "Not Found" })
      : Response.json(body);
  });
  return seen;
}

test("llama-swap's reported context is the model's context", async () => {
  serve({
    "http://llama-swap:8080/v1/models": {
      data: [
        { id: "other", context_length: 8192 },
        { id: "qwen4-35b-a3b", context_length: 409600, meta: { n_ctx: 32768 } },
      ],
    },
  });
  expect(await discoverModelLimits(provider(), "qwen4-35b-a3b")).toEqual({
    contextTokens: 32768,
    maxOutputTokens: null,
  });
});

test("vLLM's max_model_len and OpenRouter's output limit are read", async () => {
  serve({
    "http://vllm/v1/models": {
      data: [{ id: "m", max_model_len: 65536, top_provider: { max_completion_tokens: 8000 } }],
    },
  });
  expect(await discoverModelLimits(provider({ baseUrl: "http://vllm/v1" }), "m")).toEqual({
    contextTokens: 65536,
    maxOutputTokens: 8000,
  });
});

test("a plain llama.cpp server's started context comes from /props", async () => {
  const seen = serve({
    "http://llama:8080/v1/models": { data: [{ id: "m", meta: { n_ctx_train: 262144 } }] },
    "http://llama:8080/props": { default_generation_settings: { n_ctx: 16384 } },
  });
  expect(await discoverModelLimits(provider({ baseUrl: "http://llama:8080/v1" }), "m")).toEqual({
    contextTokens: 16384,
    maxOutputTokens: null,
  });
  expect(seen).toEqual(["http://llama:8080/v1/models", "http://llama:8080/props"]);
});

test("a server that says nothing leaves the limits unknown", async () => {
  serve({ "http://llama:8080/v1/models": { data: [{ id: "m" }] } });
  expect(await discoverModelLimits(provider({ baseUrl: "http://llama:8080/v1" }), "m")).toEqual({
    contextTokens: null,
    maxOutputTokens: null,
  });
});

test("resolved limits are cached and a failed lookup counts as unknown", async () => {
  const seen = serve({
    "http://llama-swap:8080/v1/models": { data: [{ id: "qwen4-35b-a3b", context_length: 32768 }] },
  });
  const model = target();
  expect(await resolveInferenceLimits(model)).toEqual({
    contextTokens: 32768,
    maxOutputTokens: null,
    reasoningTokens: 8192,
  });
  await resolveInferenceLimits(model);
  expect(seen).toHaveLength(1);

  vi.stubGlobal("fetch", async () => {
    throw new TypeError("fetch failed");
  });
  expect(await resolveInferenceLimits(target({ provider: provider() }))).toEqual({
    contextTokens: null,
    maxOutputTokens: null,
    reasoningTokens: 8192,
  });
});

test("hosted models use the known limits without asking", async () => {
  const seen = serve({});
  const claude = target({
    provider: provider({ kind: "anthropic", baseUrl: null }),
    model: "claude-opus-5-5",
    reasoningEffort: "high",
  });
  expect(await resolveInferenceLimits(claude)).toEqual({
    contextTokens: 200_000,
    maxOutputTokens: 64_000,
    reasoningTokens: 16384,
  });
  expect(seen).toEqual([]);
  expect(knownModelLimits("anthropic", "claude-opus-4-1")?.maxOutputTokens).toBe(32_000);
  expect(knownModelLimits("openai", "gpt-4o-mini")?.contextTokens).toBe(128_000);
  expect(knownModelLimits("openai-compatible", "claude-opus-5-5")).toBeNull();
});

test("thinking set aside follows the effort and the provider", () => {
  expect(reasoningTokens(target())).toBe(8192);
  expect(reasoningTokens(target({ reasoningEffort: "none" }))).toBe(0);
  expect(reasoningTokens(target({ reasoningEffort: "max" }))).toBe(32768);
  const anthropic = provider({ kind: "anthropic" });
  expect(reasoningTokens(target({ provider: anthropic }))).toBe(0);
  expect(reasoningTokens(target({ provider: anthropic, reasoningEffort: "low" }))).toBe(2048);
});
