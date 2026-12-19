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
// request to its /models endpoint. Any response but a gateway outage counts,
// a 401 or 404 included, since then the provider is up and the work itself
// will say what is wrong.
export async function probeProvider(
  provider: Pick<AiProviderConnection, "kind" | "baseUrl" | "apiKey">,
): Promise<{ answered: boolean; detail: string }> {
  const baseURL = providerBaseUrl(provider);
  if (!baseURL) return { answered: true, detail: "no base URL" };
  const url = `${baseURL}/models`;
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
