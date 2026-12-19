import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ResolvedAiModel } from "@rainbot/db";
import {
  AiConfigurationError,
  AiServiceUnavailableError,
  UnrecoverableTaskError,
} from "./errors.ts";

const models = vi.hoisted(() => ({ target: null as ResolvedAiModel | null }));
// The provider's busy row (ai_busy_providers), in memory.
const busy = vi.hoisted(() => ({ row: null as unknown }));

vi.mock("@rainbot/db", () => ({
  resolveAiModel: async () => models.target,
  getAiOutage: async () => null,
  getAiBusy: async () => busy.row,
  updateAiBusy: async (
    _providerId: string,
    update: (current: unknown) => { next: unknown; result: unknown },
  ) => {
    const { next, result } = update(busy.row);
    busy.row = next;
    return result;
  },
  isAiBusyWait: (reason: string | null) => reason?.endsWith("_busy") ?? false,
}));

const { diarizationModel, parseDiarization, requestDiarization } = await import("./diarization.ts");

const model: ResolvedAiModel = {
  job: "diarization",
  provider: {
    id: "p1",
    name: "llama-swap",
    kind: "openai-compatible",
    baseUrl: "http://audio.test/v1",
    apiKey: null,
    updatedAt: new Date(0),
  },
  model: "nemotron-3-diar",
  reasoningEffort: null,
  source: "default",
};

describe("parseDiarization", () => {
  it("reads audio.cpp's stream, keeping only its final turns", () => {
    const body = [
      'data: {"type":"diarization.delta","speaker_turns":[{"start_sample":0,"end_sample":16000,"speaker_id":"speaker_0"}],"sample_rate":16000}',
      "",
      'data: {"type":"diarization.done","speaker_turns":[{"start_sample":0,"end_sample":32000,"speaker_id":"speaker_0","confidence":1},{"start_sample":32000,"end_sample":40000,"speaker_id":"speaker_1"}],"sample_rate":16000,"timing":{"ttft_ms":12}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    expect(parseDiarization("text/event-stream", body)).toEqual([
      { speaker: "speaker_0", start: 0, end: 2 },
      { speaker: "speaker_1", start: 2, end: 2.5 },
    ]);
  });

  it("reads audio.cpp's details response and OpenAI diarized_json", () => {
    expect(
      parseDiarization(
        "application/json",
        JSON.stringify({
          text: "",
          speaker_turns: [{ start_sample: 8000, end_sample: 24000, speaker_id: "speaker_2" }],
          sample_rate: 16000,
        }),
      ),
    ).toEqual([{ speaker: "speaker_2", start: 0.5, end: 1.5 }]);
    expect(
      parseDiarization(
        "application/json; charset=utf-8",
        JSON.stringify({
          task: "diarize",
          segments: [
            { id: 0, speaker: "SPEAKER_00", start: 0, end: 2.34 },
            { id: 1, speaker: "SPEAKER_01", start: 2.34, end: 4.1 },
            { id: 2, speaker: "SPEAKER_01", start: 5, end: 5 },
          ],
        }),
      ),
    ).toEqual([
      { speaker: "SPEAKER_00", start: 0, end: 2.34 },
      { speaker: "SPEAKER_01", start: 2.34, end: 4.1 },
    ]);
  });

  it("reads an OpenAI-style stream of speaker segments", () => {
    const body = [
      'data: {"type":"transcript.text.segment","speaker":"A","start":0,"end":1.5,"text":"Hi"}',
      'data: {"type":"transcript.text.segment","speaker":"B","start":1.5,"end":3,"text":"Hello"}',
      'data: {"type":"transcript.text.done","text":"Hi Hello"}',
    ].join("\n\n");
    expect(parseDiarization("text/event-stream", body)).toEqual([
      { speaker: "A", start: 0, end: 1.5 },
      { speaker: "B", start: 1.5, end: 3 },
    ]);
  });

  it("counts an empty final result as no speakers, and text alone as no answer", () => {
    expect(
      parseDiarization(
        "text/event-stream",
        'data: {"type":"diarization.done","speaker_turns":[],"sample_rate":16000}\n\ndata: [DONE]\n',
      ),
    ).toEqual([]);
    expect(() =>
      parseDiarization("application/json", JSON.stringify({ text: "hello", timing: {} })),
    ).toThrow(/no speaker turns/);
    expect(() =>
      parseDiarization("text/event-stream", 'data: {"type":"error","error":{"message":"busy"}}\n'),
    ).toThrow(/busy/);
  });
});

describe("requestDiarization", () => {
  let server: http.Server;
  let base = "";
  let reply: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void;
  let directory = "";
  let wav = "";

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => reply(req, Buffer.concat(chunks).toString("latin1"), res));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    directory = mkdtempSync(path.join(tmpdir(), "libby-diar-"));
    wav = path.join(directory, "audio.wav");
    writeFileSync(wav, Buffer.from("RIFF....WAVEfmt fake audio bytes"));
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  afterEach(() => {
    models.target = null;
    busy.row = null;
  });

  const target = () => ({ ...model, endpoint: `${base}/audio/transcriptions`, recovering: false });

  it("streams the WAV after the model, and reads the turns", async () => {
    let seen = "";
    reply = (req, body, res) => {
      seen = body;
      expect(req.url).toBe("/v1/audio/transcriptions");
      expect(req.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"type":"diarization.done","speaker_turns":[{"start_sample":0,"end_sample":16000,"speaker_id":"speaker_0"}],"sample_rate":16000}\n\ndata: [DONE]\n\n',
      );
    };
    await expect(requestDiarization(wav, target())).resolves.toEqual([
      { speaker: "speaker_0", start: 0, end: 1 },
    ]);
    // The model leads, so llama-swap can route before the file arrives.
    expect(seen.indexOf('name="model"')).toBeLessThan(seen.indexOf('name="file"'));
    expect(seen).toContain("nemotron-3-diar");
    expect(seen).toContain('name="stream"\r\n\r\ntrue');
    expect(seen).toContain('filename="recording.wav"');
    expect(seen).toContain("fake audio bytes");
  });

  it("waits for the settings when the model can't diarize", async () => {
    reply = (_req, _body, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"error":"model not found"}');
    };
    await expect(requestDiarization(wav, target())).rejects.toMatchObject({
      name: "AiConfigurationError",
      reason: "diarization_unsupported",
    });

    reply = (_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"text":"just words","timing":{}}');
    };
    const error = await requestDiarization(wav, target()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiConfigurationError);
    expect((error as AiConfigurationError).reason).toBe("diarization_unsupported");

    reply = (_req, _body, res) => {
      res.writeHead(401);
      res.end("no");
    };
    await expect(requestDiarization(wav, target())).rejects.toMatchObject({
      reason: "diarization_refused",
    });
  });

  it("holds for an outage and fails a refused recording", async () => {
    reply = (_req, _body, res) => {
      res.writeHead(503);
      res.end("loading");
    };
    await expect(requestDiarization(wav, target())).rejects.toBeInstanceOf(
      AiServiceUnavailableError,
    );
    reply = (_req, _body, res) => {
      res.writeHead(400);
      res.end('{"error":{"message":"only WAV audio uploads are currently supported"}}');
    };
    await expect(requestDiarization(wav, target())).rejects.toBeInstanceOf(UnrecoverableTaskError);

    const closed = { ...target(), endpoint: "http://127.0.0.1:1/v1/audio/transcriptions" };
    await expect(requestDiarization(wav, closed)).rejects.toMatchObject({
      name: "AiServiceUnavailableError",
      reason: "diarization_unreachable",
    });
  });

  it("goes through the busy hold on 429s, like transcription", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    reply = (_req, _body, res) => {
      res.writeHead(429);
      res.end("too many requests");
    };
    // A lone 429 is a strike: an ordinary retry.
    const strike = await requestDiarization(wav, target()).catch((e: unknown) => e);
    expect(strike).not.toBeInstanceOf(AiServiceUnavailableError);
    expect(String(strike)).toMatch(/429/);
    // A second in a row makes the provider busy and holds the upload.
    await expect(requestDiarization(wav, target())).rejects.toMatchObject({
      name: "AiServiceUnavailableError",
      reason: "diarization_busy",
    });
    // While held, the next upload waits its turn without sending anything.
    let sent = false;
    reply = (_req, _body, res) => {
      sent = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"speaker_turns":[],"sample_rate":16000}');
    };
    await expect(requestDiarization(wav, target())).rejects.toMatchObject({
      reason: "diarization_busy",
    });
    expect(sent).toBe(false);
    warn.mockRestore();
    log.mockRestore();
  });

  it("holds at once when the server says when to come back", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    reply = (_req, _body, res) => {
      res.writeHead(429, { "retry-after": "30" });
      res.end("busy");
    };
    const hold = await requestDiarization(wav, target()).catch((e: unknown) => e);
    expect(hold).toBeInstanceOf(AiServiceUnavailableError);
    expect((hold as AiServiceUnavailableError).delaySeconds).toBeGreaterThanOrEqual(30);
    warn.mockRestore();
  });

  it("waits for a model before anything is downloaded", async () => {
    models.target = null;
    await expect(diarizationModel("campaign-1")).rejects.toMatchObject({
      reason: "diarization_no_model",
    });
    models.target = { ...model, provider: { ...model.provider, kind: "anthropic" } };
    await expect(diarizationModel("campaign-1")).rejects.toMatchObject({
      reason: "diarization_unsupported",
    });
    models.target = model;
    await expect(diarizationModel("campaign-1")).resolves.toMatchObject({
      endpoint: "http://audio.test/v1/audio/transcriptions",
      recovering: false,
    });
  });
});
