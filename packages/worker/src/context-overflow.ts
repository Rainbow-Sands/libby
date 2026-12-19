import { APICallError } from "ai";

// A request too big for the model's context window. Sending it again can't
// help: an admin has to pick a model with a larger context (or the request
// has to get smaller) first. Shared by the recap pipeline's error handling
// (tasks.ts) and anything that wants to react to an overflow itself, such as
// a retry with smaller pieces.
export interface ContextOverflow {
  // The model's context size in tokens, when the provider said (llama.cpp's
  // `n_ctx`, OpenAI's "maximum context length is N tokens").
  contextTokens: number | null;
  // How many tokens the request needed, when the provider said.
  requestTokens: number | null;
}

// What providers say when a request doesn't fit the context, matched
// against the error's message and response body:
// - llama.cpp: 400 `exceed_context_size_error`, "the request exceeds the
//   available context size, try increasing it" (with `n_ctx` and
//   `n_prompt_tokens` in the body)
// - OpenAI and vLLM: `context_length_exceeded`, "This model's maximum
//   context length is N tokens"; the Responses API: "Your input exceeds the
//   context window of this model"
// - Anthropic: "prompt is too long: N tokens > M maximum"
// - Gemini: "The input token count (N) exceeds the maximum number of tokens
//   allowed (M)"
// - Mistral: "Prompt contains N tokens ... too large for model with M
//   maximum context length"
// - LM Studio: "greater than the context length", "context the overflows"
// - Bedrock: "Input is too long for requested model"
// - llama-cpp-python: "Requested tokens (N) exceed context window of M"
const OVERFLOW_PATTERNS = [
  /exceed_context_size_error/i,
  /exceeds? (the )?(available )?context (size|window|length)/i,
  /context_length_exceeded/i,
  /maximum context length/i,
  /prompt is too long/i,
  /input token count.*exceeds the maximum/i,
  /input is too long for requested model/i,
  /greater than the context length/i,
  /context the overflows/i,
  /context (size|window|length) (has been )?exceeded/i,
];

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (APICallError.isInstance(error)) {
    return [error.message, error.responseBody ?? ""].join("\n");
  }
  if (error instanceof Error) return error.message;
  // A stream's error event can be a plain object.
  if (error && typeof error === "object") {
    try {
      return JSON.stringify(error);
    } catch {
      return "";
    }
  }
  return "";
}

function positive(value: unknown): number | null {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number > 0 ? number : null;
}

// llama.cpp puts the sizes beside the message in its error body.
function llamaCppSizes(body: string | undefined): Partial<ContextOverflow> {
  if (!body) return {};
  try {
    const parsed = JSON.parse(body) as { error?: Record<string, unknown> };
    const detail = parsed.error ?? (parsed as Record<string, unknown>);
    return {
      contextTokens: positive(detail.n_ctx),
      requestTokens: positive(detail.n_prompt_tokens),
    };
  } catch {
    return {};
  }
}

function firstMatch(text: string, patterns: RegExp[]): number | null {
  for (const pattern of patterns) {
    const found = positive(text.match(pattern)?.[1]);
    if (found) return found;
  }
  return null;
}

// Null unless the error says the request didn't fit the model's context: an
// APICallError, a plain Error or stream error object, or a message.
export function contextOverflow(error: unknown): ContextOverflow | null {
  const text = errorText(error);
  if (!OVERFLOW_PATTERNS.some((pattern) => pattern.test(text))) return null;
  const fromBody = APICallError.isInstance(error) ? llamaCppSizes(error.responseBody) : {};
  return {
    contextTokens:
      fromBody.contextTokens ??
      firstMatch(text, [
        /"?n_ctx"?\s*[:=]\s*(\d+)/,
        /maximum context length is (\d+)/i,
        /exceed context window of (\d+)/i,
        /tokens > (\d+) maximum/i,
        /maximum number of tokens allowed \((\d+)\)/i,
        /model with (\d+) maximum context length/i,
      ]),
    requestTokens:
      fromBody.requestTokens ??
      firstMatch(text, [
        /"?n_prompt_tokens"?\s*[:=]\s*(\d+)/,
        /resulted in (\d+) tokens/i,
        // vLLM and OpenAI's "you requested N tokens" counts the completion
        // budget too, which would overstate the session: only the prompt's
        // own count is taken.
        /(\d+) in the messages/i,
        /requested tokens \((\d+)\)/i,
        /prompt is too long: (\d+) tokens/i,
        /input token count \((\d+)\)/i,
        /prompt contains (\d+) tokens/i,
      ]),
  };
}
