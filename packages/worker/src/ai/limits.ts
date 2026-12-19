import type { ResolvedAiModel } from "@rainbot/db";
import { discoverModelLimits } from "./discovery.ts";
import { knownModelLimits, reasoningTokens, type ModelLimits } from "./models.ts";

export interface InferenceLimits extends ModelLimits {
  // Tokens set aside for thinking in every answer.
  reasoningTokens: number;
}

// A discovered limit is kept for ten minutes, and a failed lookup for one, so
// a session's dozen calls ask the server once and a restarted server with a
// new context is noticed soon.
const KNOWN_FOR_MS = 10 * 60_000;
const UNKNOWN_FOR_MS = 60_000;
const discovered = new Map<string, { limits: ModelLimits; until: number }>();

// The context window and output limit of the model a job resolved to, from
// the known hosted models or what an OpenAI-compatible server reports. A
// server that doesn't answer leaves them unknown; the recap pipeline then
// sizes its prompts for DEFAULT_CONTEXT_TOKENS.
export async function resolveInferenceLimits(target: ResolvedAiModel): Promise<InferenceLimits> {
  const reasoning = reasoningTokens(target);
  const known = knownModelLimits(target.provider.kind, target.model);
  if (known) return { ...known, reasoningTokens: reasoning };
  if (target.provider.kind !== "openai-compatible") {
    return { contextTokens: null, maxOutputTokens: null, reasoningTokens: reasoning };
  }
  const key = `${target.provider.id}:${target.provider.updatedAt.getTime()}:${target.model}`;
  const cached = discovered.get(key);
  if (cached && cached.until > Date.now()) return { ...cached.limits, reasoningTokens: reasoning };
  let limits: ModelLimits;
  try {
    limits = await discoverModelLimits(target.provider, target.model);
  } catch {
    limits = { contextTokens: null, maxOutputTokens: null };
  }
  discovered.set(key, {
    limits,
    until: Date.now() + (limits.contextTokens ? KNOWN_FOR_MS : UNKNOWN_FOR_MS),
  });
  return { ...limits, reasoningTokens: reasoning };
}
