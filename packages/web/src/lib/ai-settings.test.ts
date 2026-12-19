import { describe, expect, it } from "vitest";
import { modelFitsJob, modelKind } from "./ai-settings.ts";

describe("modelKind", () => {
  it.each([
    ["qwen3-embedding-4b", "embedding"],
    ["text-embedding-3-small", "embedding"],
    ["nomic-embed-text", "embedding"],
    ["bge-m3", "embedding"],
    ["bge-reranker-v2-m3", "embedding"],
    ["whisper-large-v3-turbo", "speech-to-text"],
    ["whisper-1", "speech-to-text"],
    ["gpt-4o-transcribe", "speech-to-text"],
    ["parakeet-tdt-0.6b", "speech-to-text"],
    ["tts-1", "other"],
    ["kokoro", "other"],
    ["dall-e-3", "other"],
    ["qwen4-35b-a3b", "text"],
    ["claude-sonnet-5-5", "text"],
    ["gpt-5.2", "text"],
    ["gemma-3-27b-it", "text"],
  ])("%s is %s", (model, kind) => {
    expect(modelKind(model)).toBe(kind);
  });
});

describe("modelFitsJob", () => {
  it("wants text models for recaps and Ask Libby", () => {
    expect(modelFitsJob("qwen4-35b-a3b", "recaps")).toBe(true);
    expect(modelFitsJob("qwen3-embedding-4b", "chat")).toBe(false);
    expect(modelFitsJob("whisper-large-v3", "recaps")).toBe(false);
  });

  it("wants speech-to-text models for transcription", () => {
    expect(modelFitsJob("whisper-large-v3", "transcription")).toBe(true);
    expect(modelFitsJob("qwen4-35b-a3b", "transcription")).toBe(false);
  });
});
