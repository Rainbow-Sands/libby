// How much of a model's context each recap-pipeline prompt may use. Token
// counts are estimated from characters: no tokenizer is shared by every
// provider, and an estimate that runs high only splits a session sooner.

import type { InferenceLimits } from "./ai/limits.ts";

// The context assumed for a model whose window is unknown: small enough for
// the local models people run, so a long session is split rather than refused.
// With thinking and the answer set aside, prompts stay near 24k tokens.
export const DEFAULT_CONTEXT_TOKENS = 32_768;

// Formatted transcripts and JSON run about 3.5 characters a token on the
// tokenizers we measured (Qwen, Claude); 3 keeps a margin for names and
// non-English text.
const CHARS_PER_TOKEN = 3;

// Room left over for the chat template, the schema the request carries and
// the estimate being off.
export const SAFETY_TOKENS = 1_024;

// A session ledger runs about 0.3 tokens for each transcript token it reads
// (21k out for a 77k transcript in the soak test), plus a floor for its fixed
// parts. Sized with a margin, since a cut-off ledger is lost.
const LEDGER_OUTPUT_RATIO = 0.4;
const LEDGER_OUTPUT_FLOOR = 2_048;

// A part shorter than this is not worth a call of its own.
const MIN_WINDOW_TOKENS = 1_500;

// Room for the recap's own answer, besides thinking.
export const RECAP_OUTPUT_TOKENS = 4_096;

// Transcript excerpts the recap reads, at most: the ledger is its account of
// the session, so more transcript only repeats it.
export const RECAP_EXCERPT_MAX_TOKENS = 12_000;

// The world update's answer, besides thinking, at most. A four-hour session
// asked for 27k tokens, which a small context can't hold and which took
// longer than every other stage together.
export const WORLD_OUTPUT_MAX_TOKENS = 16_384;

export interface PromptLimits extends InferenceLimits {
  // A fixed transcript window for the ledger, in tokens, in place of one sized
  // from the context. For tests and the eval harness.
  chunkTokens?: number | null;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function contextTokens(limits: PromptLimits): number {
  return limits.contextTokens ?? DEFAULT_CONTEXT_TOKENS;
}

// The output limit to send with a prompt of this size: what the context has
// left, within the model's own limit. Undefined when neither is known, so the
// provider's default applies: an unknown context is only assumed small for
// splitting work, never to cut an answer short.
export function maxOutputTokens(limits: PromptLimits, promptTokens: number): number | undefined {
  const room = limits.contextTokens ? limits.contextTokens - promptTokens - SAFETY_TOKENS : null;
  const cap = limits.maxOutputTokens;
  if (room === null) return cap ?? undefined;
  const allowed = Math.max(1, cap ? Math.min(cap, room) : room);
  return allowed;
}

// How many transcript tokens one ledger call may read, given the tokens of
// the rest of its prompt (system prompt, glossary, earlier notes and what
// earlier parts found), leaving room for its thinking and its answer.
export function ledgerWindowTokens(limits: PromptLimits, fixedTokens: number): number {
  if (limits.chunkTokens) return limits.chunkTokens;
  const answer = limits.reasoningTokens + LEDGER_OUTPUT_FLOOR;
  const room = contextTokens(limits) - fixedTokens - answer - SAFETY_TOKENS;
  let window = Math.floor(room / (1 + LEDGER_OUTPUT_RATIO));
  if (limits.maxOutputTokens) {
    window = Math.min(window, Math.floor((limits.maxOutputTokens - answer) / LEDGER_OUTPUT_RATIO));
  }
  return Math.max(MIN_WINDOW_TOKENS, window);
}

// The limits to try again with after a prompt did not fit: the context the
// refusal named, when it named one, and in any case well under what was
// assumed, so the work is split into smaller parts.
export function smallerLimits(limits: PromptLimits, reported: number | null): PromptLimits {
  const shrunk = Math.floor(contextTokens(limits) * 0.6);
  return {
    ...limits,
    contextTokens: reported ? Math.min(reported, shrunk) : shrunk,
    chunkTokens: limits.chunkTokens ? Math.floor(limits.chunkTokens / 2) : null,
  };
}
