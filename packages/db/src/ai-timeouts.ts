// How long Libby waits on one AI request before calling it slow: for the
// response headers, and then between pieces of the body. Node's fetch gives
// up after 5 minutes of either, which a local model can take just to load or
// to read a long prompt before it writes a word. Background work (run
// stages, world updates, recap links, and any later job that calls a model
// server) waits AI_REQUEST_TIMEOUT_SECONDS; Ask Libby, which someone is
// watching, waits AI_CHAT_TIMEOUT_SECONDS. Speaker detection, which sends a
// whole recording and hears nothing back until the server has been through
// all of it (on a CPU, perhaps hours), waits AI_DIARIZATION_TIMEOUT_SECONDS.
// A clip, often from a session still being recorded, waits
// AI_TRANSCRIPTION_TIMEOUT_SECONDS plus its own length (see
// transcriptionTimeoutSeconds), so a whisper server that takes connections
// but never answers turns it into a gap in minutes, not hours.
// Unset means the default. Each service that makes such requests reads its
// variable in its env module, so a bad value stops it at startup (in the bot,
// which has to record all the same, it only turns off Ask Libby).

export const DEFAULT_AI_REQUEST_TIMEOUT_SECONDS = 30 * 60;
export const DEFAULT_AI_CHAT_TIMEOUT_SECONDS = 5 * 60;
export const DEFAULT_AI_DIARIZATION_TIMEOUT_SECONDS = 4 * 60 * 60;
export const DEFAULT_AI_TRANSCRIPTION_TIMEOUT_SECONDS = 5 * 60;

export type AiTimeoutKind = "background" | "chat" | "diarization" | "transcription";

// How long pg-boss lets a job that calls a model run before it expires it and
// hands it to another worker: a day, the most pg-boss allows. A worker that
// dies is noticed sooner, by the job's missed heartbeats.
export const AI_JOB_EXPIRY_SECONDS = 24 * 60 * 60;

// The longest timeouts whose calls still fit in AI_JOB_EXPIRY_SECONDS, so a
// call in progress is never expired under its job: a run step makes three
// calls (ledger, recap, title), each of which may wait the timeout for its
// headers and again for a gap in its answer, with room to spare; speaker
// detection makes one long call.
export const MAX_AI_REQUEST_TIMEOUT_SECONDS = AI_JOB_EXPIRY_SECONDS / 8;
export const MAX_AI_DIARIZATION_TIMEOUT_SECONDS = AI_JOB_EXPIRY_SECONDS / 3;

function seconds(name: string, fallback: number, max = Infinity): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number of seconds`);
  }
  if (parsed > max) {
    throw new Error(`${name} can be at most ${max} seconds, so its jobs never expire under it`);
  }
  return parsed;
}

export function aiRequestTimeoutSeconds(kind: AiTimeoutKind = "background"): number {
  switch (kind) {
    case "chat":
      return seconds("AI_CHAT_TIMEOUT_SECONDS", DEFAULT_AI_CHAT_TIMEOUT_SECONDS);
    case "diarization":
      return seconds(
        "AI_DIARIZATION_TIMEOUT_SECONDS",
        DEFAULT_AI_DIARIZATION_TIMEOUT_SECONDS,
        MAX_AI_DIARIZATION_TIMEOUT_SECONDS,
      );
    case "transcription":
      return seconds(
        "AI_TRANSCRIPTION_TIMEOUT_SECONDS",
        DEFAULT_AI_TRANSCRIPTION_TIMEOUT_SECONDS,
        MAX_AI_REQUEST_TIMEOUT_SECONDS,
      );
    case "background":
      return seconds(
        "AI_REQUEST_TIMEOUT_SECONDS",
        DEFAULT_AI_REQUEST_TIMEOUT_SECONDS,
        MAX_AI_REQUEST_TIMEOUT_SECONDS,
      );
  }
}

// How long one clip's transcription waits: AI_TRANSCRIPTION_TIMEOUT_SECONDS
// (room for the server to load its model) plus the clip's length, since a
// slow whisper takes about as long as the audio, rounded up to a whole minute
// (each distinct timeout keeps its own connection pool; see the worker's
// ai/http.ts), at most MAX_AI_REQUEST_TIMEOUT_SECONDS. A clip whose length is unknown (an uploaded
// track in a format Libby doesn't measure, likely hours long) waits as long
// as background work, or the transcription timeout if that is longer.
export function transcriptionTimeoutSeconds(clipSeconds: number | null): number {
  const base = aiRequestTimeoutSeconds("transcription");
  if (clipSeconds === null || !Number.isFinite(clipSeconds) || clipSeconds < 0) {
    return Math.max(base, aiRequestTimeoutSeconds("background"));
  }
  return Math.min(MAX_AI_REQUEST_TIMEOUT_SECONDS, base + Math.ceil(clipSeconds / 60) * 60);
}
