import type { AiJob, AiProviderKind, AiReasoningEffort } from "@rainbot/db";

// Labels and choices for the admin page's AI settings. Free of server imports.

export const AI_JOB_ORDER: AiJob[] = [
  "recaps",
  "chat",
  "transcription",
  "diarization",
  "speaker_embedding",
];

export const AI_JOB_LABELS: Record<AiJob, { name: string; detail: string }> = {
  recaps: {
    name: "Recaps and world",
    detail: "Session ledger, recap, title, world wiki updates, recap links",
  },
  chat: { name: "Ask Libby", detail: "Questions and corrections in the side pane" },
  transcription: {
    name: "Transcription",
    detail: "Every voice clip. Needs an OpenAI-compatible provider with audio transcription.",
  },
  diarization: {
    name: "Speaker detection",
    detail:
      "Who speaks when in a one-microphone upload. Needs a diarization model on audio.cpp, such as Nemotron 3 Diarization.",
  },
  speaker_embedding: {
    name: "Voice memory",
    detail:
      "Optional. Lets Who's who recognise members' voices from earlier sessions. Needs a speaker model on audio.cpp, such as ReDimNet2+.",
  },
};

// Jobs that send audio rather than text: they take no thinking setting.
export function isAudioJob(job: AiJob): boolean {
  return job === "transcription" || job === "diarization" || job === "speaker_embedding";
}

export const AI_PROVIDER_KIND_LABELS: Record<AiProviderKind, { name: string; detail: string }> = {
  anthropic: { name: "Anthropic", detail: "Claude models" },
  openai: { name: "OpenAI", detail: "GPT models" },
  "openai-compatible": {
    name: "OpenAI-compatible",
    detail: "llama-swap, llama.cpp, vLLM, Ollama, OpenRouter…",
  },
};

// Anthropic has no "minimal" effort.
export function effortsFor(kind: AiProviderKind): AiReasoningEffort[] {
  const all: AiReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  return kind === "anthropic" ? all.filter((effort) => effort !== "minimal") : all;
}

export function effortLabel(effort: AiReasoningEffort | null): string {
  return effort ? `Effort: ${effort}` : "Thinking: default";
}

// Transcription and speaker detection post to the OpenAI audio endpoint,
// which Anthropic lacks. Voice memory uses audio.cpp's own task route, which
// only an OpenAI-compatible server (audio.cpp itself, or llama-swap) has.
export function providerFitsJob(kind: AiProviderKind, job: AiJob): boolean {
  if (job === "speaker_embedding") return kind === "openai-compatible";
  return !isAudioJob(job) || kind !== "anthropic";
}

// What a model ID says it does, going by the names providers commonly use.
// "text" covers chat and completion models, and anything we can't place.
export type AiModelKind =
  | "text"
  | "speech-to-text"
  | "diarization"
  | "speaker-embedding"
  | "embedding"
  | "other";

const MODEL_KIND_PATTERNS: [AiModelKind, RegExp][] = [
  // Before speech-to-text: "gpt-4o-transcribe-diarize" finds speakers.
  ["diarization", /diari[sz]|sortformer|pyannote|\bdiar\b/i],
  [
    "speaker-embedding",
    /redimnet|wespeaker|ecapa|campplus|titanet|speaker (embed|enc|verif)|\bspk\b/i,
  ],
  ["speech-to-text", /whisper|transcri|parakeet|canary|\bstt\b|speech to text|\basr\b/i],
  ["embedding", /embed|\bbge\b|\be5\b|\bgte\b|minilm|mpnet|colbert|rerank/i],
  // Image, video and voice generators, and moderation classifiers.
  [
    "other",
    new RegExp(
      [
        // Images
        String.raw`\bimage\b|\bimagen\b|dall e|stable diffusion|\bsdxl\b|\bsd\s?[123]`,
        String.raw`flux|midjourney|ideogram|recraft|seedream|\bhidream\b|playground v`,
        // Video
        String.raw`\bvideo\b|\bsora\b|\bveo\b|\bkling\b|seedance|\bwan\s?\d|\bltxv?\b`,
        String.raw`cogvideo|\bmochi\b|\bhailuo\b|\bpika\b|\brunway\b|\bgen\s?[34]\b`,
        // Voice and music
        String.raw`\btts\b|text to speech|kokoro|\bxtts\b|orpheus|\bbark\b|parler|cosyvoice`,
        String.raw`fish speech|\bstyletts|\bf5\b|chatterbox|\bdia\b|\bcsm\b|\bzonos\b`,
        String.raw`elevenlabs|musicgen|\blyria\b|stable audio|\bsuno\b|\budio\b`,
        // Moderation
        "moderation",
      ].join("|"),
      "i",
    ),
  ],
];

export function modelKind(model: string): AiModelKind {
  // Treat separators as word breaks so "qwen3-embedding-4b" and "bge_m3" match.
  const words = model.replace(/[-_./:]+/g, " ");
  for (const [kind, pattern] of MODEL_KIND_PATTERNS) if (pattern.test(words)) return kind;
  return "text";
}

// The kind of model each job needs.
const JOB_MODEL_KINDS: Record<AiJob, AiModelKind> = {
  recaps: "text",
  chat: "text",
  transcription: "speech-to-text",
  diarization: "diarization",
  speaker_embedding: "speaker-embedding",
};

export function jobModelKind(job: AiJob): AiModelKind {
  return JOB_MODEL_KINDS[job];
}

// Whether a model looks right for a job, going by its name.
export function modelFitsJob(model: string, job: AiJob): boolean {
  return modelKind(model) === JOB_MODEL_KINDS[job];
}

// Finishes "<model> looks like …".
export const MODEL_KIND_LABELS: Record<AiModelKind, string> = {
  text: "a text model",
  "speech-to-text": "a speech-to-text model",
  diarization: "a speaker detection (diarization) model",
  "speaker-embedding": "a speaker embedding model",
  embedding: "an embedding model",
  other: "an image, video, voice or moderation model",
};
