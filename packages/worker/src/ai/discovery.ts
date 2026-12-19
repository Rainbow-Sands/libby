import type { AiProviderConnection } from "@rainbot/db";
import { providerBaseUrl } from "./models.ts";
import { OUTAGE_STATUSES } from "./reachability.ts";

const TIMEOUT_MS = 10_000;
const ANTHROPIC_VERSION = "2023-06-01";

interface ModelList {
  data?: { id?: unknown }[];
  has_more?: boolean;
  last_id?: string;
}

function headers(provider: Pick<AiProviderConnection, "kind" | "apiKey">): HeadersInit {
  if (provider.kind === "anthropic") {
    return {
      "anthropic-version": ANTHROPIC_VERSION,
      ...(provider.apiKey ? { "x-api-key": provider.apiKey } : {}),
    };
  }
  return provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {};
}

async function fetchPage(url: string, init: RequestInit): Promise<ModelList> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Couldn't reach ${url}: ${detail}`, { cause: error });
  }
  if (!response.ok) {
    const body = (await response.text()).trim().slice(0, 300);
    throw new Error(
      `${url} answered ${response.status} ${response.statusText}${body ? `: ${body}` : ""}`,
    );
  }
  return (await response.json()) as ModelList;
}

// Lists the models a provider offers through its /models endpoint. Anthropic,
// OpenAI and OpenAI-compatible servers (llama-swap included) share the shape
// { data: [{ id }] }; Anthropic pages with has_more and last_id.
export async function listProviderModels(
  provider: Pick<AiProviderConnection, "kind" | "baseUrl" | "apiKey">,
): Promise<string[]> {
  const baseURL = providerBaseUrl(provider);
  if (!baseURL) throw new Error("Enter the provider's base URL first.");
  const init = { headers: headers(provider) };
  const models = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const url = new URL(`${baseURL}/models`);
    if (provider.kind === "anthropic") {
      url.searchParams.set("limit", "1000");
      if (after) url.searchParams.set("after_id", after);
    }
    const list = await fetchPage(url.toString(), init);
    if (!Array.isArray(list.data)) throw new Error(`${url} didn't return a model list`);
    for (const model of list.data) {
      if (typeof model.id === "string" && model.id) models.add(model.id);
    }
    if (!list.has_more || !list.last_id) break;
    after = list.last_id;
  }
  return [...models].toSorted((a, b) => a.localeCompare(b));
}

// Whether a provider answers at all, for the worker's outage probe: one
// bodiless GET to the endpoint the held work uses. Any response but a gateway
// outage counts, a 404 or 405 included, since a server that answers would
// also answer the work's own request.
export async function probeProvider(
  provider: Pick<AiProviderConnection, "kind" | "apiKey">,
  url: string,
): Promise<{ answered: boolean; detail: string }> {
  try {
    const response = await fetch(url, {
      headers: headers(provider),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    const detail = `${url} answered ${response.status} ${response.statusText}`;
    return { answered: !OUTAGE_STATUSES.has(response.status), detail };
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    return {
      answered: false,
      detail: `Couldn't reach ${url}: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

interface ModelEntry {
  id?: unknown;
  context_length?: unknown;
  context_window?: unknown;
  max_model_len?: unknown;
  meta?: { n_ctx?: unknown; llamaswap?: { n_ctx?: unknown } };
  top_provider?: { context_length?: unknown; max_completion_tokens?: unknown };
}

function positive(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return null;
}

// The context window and output limit an OpenAI-compatible server reports
// for one model in its /models list: llama-swap's context_length and n_ctx,
// vLLM's max_model_len, OpenRouter's context_length and top_provider. A plain
// llama.cpp server only lists its training context (n_ctx_train), which says
// nothing about the context it was started with, so its /props is read for
// that. Null fields when the server doesn't say.
export async function discoverModelLimits(
  provider: Pick<AiProviderConnection, "kind" | "baseUrl" | "apiKey">,
  model: string,
): Promise<{ contextTokens: number | null; maxOutputTokens: number | null }> {
  const baseURL = providerBaseUrl(provider);
  const unknown = { contextTokens: null, maxOutputTokens: null };
  if (!baseURL || provider.kind !== "openai-compatible") return unknown;
  const init = { headers: headers(provider) };
  const list = (await fetchPage(`${baseURL}/models`, init)) as { data?: ModelEntry[] };
  const entry = Array.isArray(list.data) ? list.data.find((m) => m.id === model) : undefined;
  const contextTokens = entry
    ? positive(
        entry.meta?.n_ctx,
        entry.meta?.llamaswap?.n_ctx,
        entry.max_model_len,
        entry.top_provider?.context_length,
        entry.context_length,
        entry.context_window,
      )
    : null;
  const maxOutputTokens = entry ? positive(entry.top_provider?.max_completion_tokens) : null;
  if (contextTokens) return { contextTokens, maxOutputTokens };
  try {
    const props = (await fetchPage(`${baseURL.replace(/\/v1$/, "")}/props`, init)) as {
      default_generation_settings?: { n_ctx?: unknown };
      n_ctx?: unknown;
    };
    return {
      contextTokens: positive(props.default_generation_settings?.n_ctx, props.n_ctx),
      maxOutputTokens,
    };
  } catch {
    return { contextTokens: null, maxOutputTokens };
  }
}
