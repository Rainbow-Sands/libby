import type { ResolvedAiModel } from "@rainbot/db";
import { Output, streamText, type FlexibleSchema } from "ai";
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

// One text completion with the model an admin picked for the job.
export async function completeText(
  target: ResolvedAiModel,
  prompt: string,
  system: string,
  abortSignal?: AbortSignal,
): Promise<SummarizationCompletion> {
  const selected = languageModel(target);
  const result = streamText({
    model: selected.model,
    system,
    prompt,
    abortSignal,
    maxRetries: 0,
    providerOptions: selected.providerOptions,
    temperature: selected.temperature,
  });

  const [content, finishReason, usage] = await Promise.all([
    result.text,
    result.finishReason,
    result.usage,
  ]);

  return {
    content,
    provider: target.provider.name,
    model: target.model,
    finishReason,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
}

// Same as completeText, but the response is validated against a schema.
// Providers with native structured output use it; the rest fall back to the
// SDK's JSON instructions and parsing.
export async function completeObject<T>(
  target: ResolvedAiModel,
  prompt: string,
  system: string,
  schema: FlexibleSchema<T>,
  name: string,
  abortSignal?: AbortSignal,
): Promise<SummarizationObjectCompletion<T>> {
  const selected = languageModel(target);
  const result = streamText({
    model: selected.model,
    system,
    prompt,
    abortSignal,
    maxRetries: 0,
    output: Output.object({ schema, name }),
    providerOptions: selected.providerOptions,
    temperature: selected.temperature,
  });

  const [object, finishReason, usage] = await Promise.all([
    result.output,
    result.finishReason,
    result.usage,
  ]);

  return {
    object,
    provider: target.provider.name,
    model: target.model,
    finishReason,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
}
