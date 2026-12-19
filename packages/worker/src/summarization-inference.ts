import type { ResolvedAiModel } from "@rainbot/db";
import { asSchema, NoOutputGeneratedError, Output, streamText, type FlexibleSchema } from "ai";
import { languageModel } from "./ai/models.ts";

export interface SummarizationCompletion {
  content: string;
  provider: string;
  model: string;
  finishReason: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface SummarizationObjectCompletion<T> extends Omit<SummarizationCompletion, "content"> {
  object: T;
}

// streamText reports a failed request (refused connection, 503, 401…) only to
// onError and rejects its results with a bare NoOutputGeneratedError. This
// keeps the request's own error so callers can tell an outage from a
// rejection, and rethrows it in place of that.
function streamErrors() {
  let failure: unknown;
  return {
    onError: ({ error }: { error: unknown }) => {
      failure ??= error;
    },
    rethrow(error: unknown): never {
      throw NoOutputGeneratedError.isInstance(error) && failure !== undefined ? failure : error;
    },
  };
}

// One text completion with the model an admin picked for the job.
export async function completeText(
  target: ResolvedAiModel,
  prompt: string,
  system: string,
  abortSignal?: AbortSignal,
): Promise<SummarizationCompletion> {
  const selected = languageModel(target);
  const errors = streamErrors();
  const result = streamText({
    model: selected.model,
    system,
    prompt,
    abortSignal,
    maxRetries: 0,
    providerOptions: selected.providerOptions,
    temperature: selected.temperature,
    onError: errors.onError,
  });

  const [content, finishReason, usage] = await Promise.all([
    result.text,
    result.finishReason,
    result.usage,
  ]).catch(errors.rethrow);

  return {
    content,
    provider: target.provider.name,
    model: target.model,
    finishReason,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
}

// OpenAI-compatible servers vary in how strictly they enforce response_format
// (llama.cpp can skip the grammar when thinking is on), so the schema is also
// spelled out in the system prompt for them.
export async function schemaInstructions<T>(schema: FlexibleSchema<T>): Promise<string> {
  const jsonSchema = await asSchema(schema).jsonSchema;
  return `Respond with only a JSON object that matches this JSON schema exactly, using these field names:\n${JSON.stringify(jsonSchema)}`;
}

// Only the finished object is read. By default the AI SDK parses the whole
// response so far after every streamed piece, which is quadratic: in a
// four-hour soak test a 27k-token world update took the worker to 856 MB.
// Without partial parsing the response is parsed once, when it ends. This
// leans on the SDK's createOutputTransformStream: a partial result of
// undefined buffers the text and emits it as one piece at text-end, so an
// onChunk here would see nothing until the end. complete-object.test.ts
// fails if an upgrade brings the per-piece parsing back.
function finalObjectOnly<O extends { parsePartialOutput: unknown }>(output: O): O {
  return { ...output, parsePartialOutput: async () => undefined };
}

// Same as completeText, but the response is validated against a schema.
export async function completeObject<T>(
  target: ResolvedAiModel,
  prompt: string,
  system: string,
  schema: FlexibleSchema<T>,
  name: string,
  options: { abortSignal?: AbortSignal; maxOutputTokens?: number } = {},
): Promise<SummarizationObjectCompletion<T>> {
  const { abortSignal, maxOutputTokens } = options;
  const selected = languageModel(target);
  const errors = streamErrors();
  const result = streamText({
    model: selected.model,
    system:
      target.provider.kind === "openai-compatible"
        ? `${system}\n\n${await schemaInstructions(schema)}`
        : system,
    prompt,
    abortSignal,
    maxOutputTokens,
    maxRetries: 0,
    output: finalObjectOnly(Output.object({ schema, name })),
    providerOptions: selected.providerOptions,
    temperature: selected.temperature,
    onError: errors.onError,
  });

  const [object, finishReason, usage] = await Promise.all([
    result.output,
    result.finishReason,
    result.usage,
  ]).catch(errors.rethrow);

  return {
    object,
    provider: target.provider.name,
    model: target.model,
    finishReason,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
}
