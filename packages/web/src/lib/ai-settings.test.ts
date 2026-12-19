import { describe, expect, it } from "vitest";
import { modelFitsJob, modelKind, providerFitsJob } from "./ai-settings.ts";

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
    ["gpt-image-1", "other"],
    ["imagen-4.0-generate-001", "other"],
    ["gemini-2.5-flash-image", "other"],
    ["qwen-image", "other"],
    ["Qwen/Qwen-Image-Edit", "other"],
    ["flux.1-dev", "other"],
    ["sd3.5-large", "other"],
    ["sora-2", "other"],
    ["veo-3.0-generate-001", "other"],
    ["wan2.1-t2v-14b", "other"],
    ["ltx-video", "other"],
    ["hunyuan-video", "other"],
    ["gpt-4o-mini-tts", "other"],
    ["xtts-v2", "other"],
    ["orpheus-3b-0.1-ft", "other"],
    ["suno/bark", "other"],
    ["parler-tts-mini", "other"],
    ["chatterbox", "other"],
    ["omni-moderation-latest", "other"],
    ["qwen4-35b-a3b", "text"],
    ["claude-sonnet-5-5", "text"],
    ["gpt-5.2", "text"],
    ["gemma-3-27b-it", "text"],
    ["qwen2.5-vl-72b-instruct", "text"],
    ["llama-3.2-11b-vision-instruct", "text"],
    ["mistral-small-3.2-24b", "text"],
    ["deepseek-v3.2", "text"],
    ["gpt-oss-120b", "text"],
    ["kimi-k2", "text"],
  ])("%s is %s", (model, kind) => {
    expect(modelKind(model)).toBe(kind);
  });
});

describe("modelFitsJob", () => {
  it("wants text models for recaps and Ask Libby", () => {
    expect(modelFitsJob("qwen4-35b-a3b", "recaps")).toBe(true);
    expect(modelFitsJob("qwen3-embedding-4b", "chat")).toBe(false);
    expect(modelFitsJob("whisper-large-v3", "recaps")).toBe(false);
    expect(modelFitsJob("sora-2", "recaps")).toBe(false);
    expect(modelFitsJob("qwen-image", "chat")).toBe(false);
    expect(modelFitsJob("orpheus-3b-0.1-ft", "chat")).toBe(false);
  });

  it("wants speech-to-text models for transcription", () => {
    expect(modelFitsJob("whisper-large-v3", "transcription")).toBe(true);
    expect(modelFitsJob("qwen4-35b-a3b", "transcription")).toBe(false);
  });
});

describe("audio jobs", () => {
  it.each([
    ["nemotron-3-diar", "diarization"],
    ["nemotron-3-diarization-q8_0", "diarization"],
    ["diar_streaming_sortformer_4spk-v2", "diarization"],
    ["gpt-4o-transcribe-diarize", "diarization"],
    ["pyannote-diarization", "diarization"],
    ["redimnet2-plus", "speaker-embedding"],
    ["wespeaker-resnet34", "speaker-embedding"],
    ["ecapa-tdnn", "speaker-embedding"],
    ["qwen3-embedding-4b", "embedding"],
  ])("%s is %s", (model, kind) => {
    expect(modelKind(model)).toBe(kind);
  });

  it("wants a diarization model for speaker detection and a speaker model for voice memory", () => {
    expect(modelFitsJob("nemotron-3-diar", "diarization")).toBe(true);
    expect(modelFitsJob("whisper-v3-turbo", "diarization")).toBe(false);
    expect(modelFitsJob("redimnet2-plus", "speaker_embedding")).toBe(true);
    expect(modelFitsJob("qwen3-embedding-4b", "speaker_embedding")).toBe(false);
    expect(modelFitsJob("nemotron-3-diar", "transcription")).toBe(false);
  });

  it("keeps Anthropic off audio, and voice memory on audio.cpp-style servers", () => {
    expect(providerFitsJob("anthropic", "diarization")).toBe(false);
    expect(providerFitsJob("openai-compatible", "diarization")).toBe(true);
    expect(providerFitsJob("openai", "speaker_embedding")).toBe(false);
    expect(providerFitsJob("openai-compatible", "speaker_embedding")).toBe(true);
  });
});
