import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { resolveAiModel, type DetectedTurn, type ResolvedAiModel } from "@rainbot/db";
import { diarizationEndpoint, modelLabel } from "./ai/models.ts";
import { isConnectionFailure, OUTAGE_STATUSES } from "./ai/reachability.ts";
import { AiConfigurationError, UnrecoverableTaskError } from "./errors.ts";
import { busyAnswered, checkBusy, providerRejected } from "./busy.ts";
import { aiServiceAnswered, checkAiService, unreachable } from "./outage.ts";
import { classifyTranscriptionFailure } from "./transcription-http.ts";

// Speaker detection for a single-microphone upload: the "diarization" model
// an admin picked, on any server that answers the OpenAI audio transcription
// route with who spoke when. The request is audio.cpp's (a 16 kHz mono WAV
// with stream=true, which its server answers with speaker turns); the extra
// fields ask an OpenAI-style server for the same thing. parseDiarization reads
// every shape those servers send, so another one is one more case there.

export interface DiarizationTarget extends ResolvedAiModel {
  endpoint: string;
  // The provider is coming back from an outage; an answer ends it.
  recovering: boolean;
}

// The diarization model for a campaign and where to send audio, checked
// before the recording is downloaded so a session waiting for the settings
// costs a query.
export async function diarizationModel(campaignId: string): Promise<DiarizationTarget> {
  const target = await resolveAiModel("diarization", campaignId);
  if (!target) {
    throw new AiConfigurationError(
      "diarization_no_model",
      "No model is set for Speaker detection. An admin can pick one under Admin › AI providers.",
    );
  }
  let endpoint: string;
  try {
    endpoint = diarizationEndpoint(target.provider);
  } catch (error) {
    throw new AiConfigurationError(
      "diarization_unsupported",
      `${(error as Error).message}. Pick another speaker detection provider.`,
      { provider: target.provider.name, model: target.model },
      { cause: error },
    );
  }
  const recovering = await checkAiService(target, "diarization_unreachable");
  // Held for a busy provider before the recording is downloaded; one that may
  // go takes its turn just before the audio is sent (requestDiarization).
  await checkBusy(target, "diarization_unreachable", { onlyIfHeld: true });
  return { ...target, endpoint, recovering };
}

interface RawTurn {
  speaker?: unknown;
  speaker_id?: unknown;
  start?: unknown;
  end?: unknown;
  start_sample?: unknown;
  end_sample?: unknown;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// One turn in seconds: audio.cpp counts samples (speaker_id, start_sample,
// end_sample with the response's sample_rate); OpenAI-style servers send
// seconds (speaker, start, end).
function turn(raw: RawTurn, sampleRate: number | null): DetectedTurn | null {
  const speaker = raw.speaker_id ?? raw.speaker;
  if (typeof speaker !== "string" && typeof speaker !== "number") return null;
  let start = number(raw.start);
  let end = number(raw.end);
  const startSample = number(raw.start_sample);
  const endSample = number(raw.end_sample);
  if ((start === null || end === null) && startSample !== null && endSample !== null) {
    if (!sampleRate) return null;
    start = startSample / sampleRate;
    end = endSample / sampleRate;
  }
  if (start === null || end === null || end <= start) return null;
  return { speaker: String(speaker), start, end };
}

function turns(list: unknown, sampleRate: unknown): DetectedTurn[] {
  if (!Array.isArray(list)) return [];
  const rate = number(sampleRate);
  return list.flatMap((raw) => {
    const parsed = raw && typeof raw === "object" ? turn(raw as RawTurn, rate) : null;
    return parsed ? [parsed] : [];
  });
}

// What one JSON object says about speakers: audio.cpp's speaker_turns (a
// response, or its diarization.done event), or OpenAI diarized_json segments.
// Null when it says nothing about them.
function turnsIn(value: Record<string, unknown>): DetectedTurn[] | null {
  if (Array.isArray(value.speaker_turns)) return turns(value.speaker_turns, value.sample_rate);
  if (
    Array.isArray(value.segments) &&
    value.segments.some((segment) => segment && typeof segment === "object" && "speaker" in segment)
  ) {
    return turns(value.segments, value.sample_rate);
  }
  return null;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// Reads a diarization answer: a JSON body, or a server-sent event stream.
// In a stream, audio.cpp's diarization.done carries every turn (its deltas
// are left out, since the final event repeats them); an OpenAI-style stream
// sends one transcript.text.segment per turn. Throws when the answer names no
// speakers at all, which means the model cannot diarize.
export function parseDiarization(contentType: string, body: string): DetectedTurn[] {
  if (!contentType.includes("text/event-stream")) {
    const value = parseObject(body);
    const found = value ? turnsIn(value) : null;
    if (found) return found;
    throw new DiarizationShapeError(body);
  }
  let final: DetectedTurn[] | null = null;
  const segments: DetectedTurn[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    const event = parseObject(data);
    if (!event) continue;
    if (event.type === "error" || event.error) {
      throw new Error(`Speaker detection failed: ${data}`);
    }
    if (event.type === "diarization.done" || event.type === "transcript.text.done") {
      final = turnsIn(event) ?? final;
    } else if (event.type === "transcript.text.segment") {
      segments.push(...turns([event], event.sample_rate));
    }
  }
  if (final) return final;
  if (segments.length > 0) return segments;
  throw new DiarizationShapeError(body);
}

export class DiarizationShapeError extends Error {
  constructor(body: string) {
    super(`The answer has no speaker turns: ${body.slice(0, 300)}`);
    this.name = "DiarizationShapeError";
  }
}

const FIELDS: [string, string][] = [
  ["stream", "true"],
  // OpenAI-style servers diarize only when asked to; audio.cpp ignores these.
  ["response_format", "diarized_json"],
  ["chunking_strategy", "auto"],
];

// Sends the recording and returns who spoke when. The WAV is streamed, never
// held in memory, and the request has no timeout: a long session can take a
// while on a CPU.
export async function requestDiarization(
  wavPath: string,
  target: DiarizationTarget,
  signal?: AbortSignal,
): Promise<DetectedTurn[]> {
  const boundary = `libby-${randomUUID()}`;
  // The model comes first so a proxy such as llama-swap can route the
  // request before the file part arrives.
  const head =
    [["model", target.model], ...FIELDS]
      .map(
        ([name, value]) =>
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      )
      .join("") +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\n` +
    "Content-Type: audio/wav\r\n\r\n";
  const tail = `\r\n--${boundary}--\r\n`;
  const { size } = await stat(wavPath);
  const url = new URL(target.endpoint);
  const client = url.protocol === "https:" ? https : http;
  const label = modelLabel(target);
  // A busy provider (429s, see busy.ts) lets one request through at a time.
  const busy = await checkBusy(target, "diarization_unreachable");
  const sentAt = new Date();

  let response: {
    status: number;
    contentType: string;
    retryAfter: string | null;
    body: string;
  };
  try {
    response = await new Promise((resolve, reject) => {
      const request = client.request(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Content-Length": Buffer.byteLength(head) + size + Buffer.byteLength(tail),
            ...(target.provider.apiKey
              ? { authorization: `Bearer ${target.provider.apiKey}` }
              : {}),
          },
          signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              contentType: String(res.headers["content-type"] ?? ""),
              retryAfter: res.headers["retry-after"] ?? null,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      request.setTimeout(0);
      request.on("error", reject);
      request.write(head);
      const file = createReadStream(wavPath);
      file.on("error", reject);
      file.on("end", () => request.end(tail));
      file.pipe(request, { end: false });
    });
  } catch (error) {
    if (!signal?.aborted && isConnectionFailure(error)) {
      throw unreachable(
        "diarization_unreachable",
        target,
        `Couldn't reach the speaker detection server at ${target.endpoint} for model ${label}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error,
      );
    }
    throw error;
  }
  if (!OUTAGE_STATUSES.has(response.status)) {
    if (target.recovering) await aiServiceAnswered(target);
    if (busy && response.status !== 429) await busyAnswered(target, sentAt);
  }

  const provider = { provider: target.provider.name, model: target.model };
  if (response.status < 200 || response.status >= 300) {
    const detail = response.body.trim() ? `: ${response.body.trim().slice(0, 500)}` : "";
    const message = `Speaker detection server returned ${response.status} for model ${label}${detail}`;
    switch (classifyTranscriptionFailure(response.status, response.body)) {
      case "unsupported":
        throw new AiConfigurationError("diarization_unsupported", message, provider);
      case "refused":
        throw new AiConfigurationError("diarization_refused", message, provider);
      case "outage":
        throw unreachable("diarization_unreachable", target, message, null);
      case "busy": {
        // Held, as diarization_busy, when the server has been busy for more
        // than one request or said when to come back; a lone 429 is an
        // ordinary retry.
        const hold = await providerRejected(target, "diarization_unreachable", message, {
          retryAfter: response.retryAfter,
          body: response.body,
          sentAt,
        });
        if (hold) throw hold;
        throw new Error(message);
      }
      case "unrecoverable":
        throw new UnrecoverableTaskError(message);
      case "retry":
        throw new Error(message);
    }
  }
  try {
    return parseDiarization(response.contentType, response.body);
  } catch (error) {
    if (error instanceof DiarizationShapeError) {
      // A model that answers with text and no speakers is a transcription
      // model, not a diarization one: only the settings can fix that.
      throw new AiConfigurationError(
        "diarization_unsupported",
        `Model ${label} didn't say who spoke when. ${error.message}`,
        provider,
      );
    }
    throw error;
  }
}
