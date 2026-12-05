import type { ResolvedAiModel } from "@rainbot/db";
import { asSchema, Output, streamText, type FlexibleSchema } from "ai";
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

// OpenAI-compatible servers vary in how strictly they enforce response_format
// (llama.cpp can skip the grammar when thinking is on), so the schema is also
// spelled out in the system prompt for them.
export async function schemaInstructions<T>(schema: FlexibleSchema<T>): Promise<string> {
  const jsonSchema = await asSchema(schema).jsonSchema;
  return `Respond with only a JSON object that matches this JSON schema exactly, using these field names:\n${JSON.stringify(jsonSchema)}`;
}

// Same as completeText, but the response is validated against a schema.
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
    system:
      target.provider.kind === "openai-compatible"
        ? `${system}\n\n${await schemaInstructions(schema)}`
        : system,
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
