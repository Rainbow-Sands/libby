import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ResolvedAiModel } from "@rainbot/db";
import { speakerEmbeddingEndpoints } from "./ai/models.ts";

const models = vi.hoisted(() => ({ target: null as ResolvedAiModel | null }));
const busy = vi.hoisted(() => ({ row: null as unknown, error: null as Error | null }));
vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  resolveAiModel: async () => models.target,
  getAiBusy: async () => {
    if (busy.error) throw busy.error;
    return busy.row;
  },
  updateAiBusy: async (
    _providerId: string,
    _job: string,
    update: (current: unknown) => { next: unknown; result: unknown },
  ) => {
    const { next, result } = update(busy.row);
    busy.row = next;
    return result;
  },
  isAiBusyWait: (reason: string | null) => reason?.endsWith("_busy") ?? false,
}));

const { embedVoice, embeddingFromTaskResult, speakerEmbeddingModel } =
  await import("./speaker-embedding.ts");

function payload(values: number[]): string {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes.toString("base64");
}

const provider = (baseUrl: string, kind: "openai-compatible" | "openai" = "openai-compatible") => ({
  id: "p1",
  name: "llama-swap",
  kind,
  baseUrl,
  apiKey: null,
  updatedAt: new Date(0),
});

describe("speaker embedding endpoints", () => {
  it("tries audio.cpp's own route, then llama-swap's", () => {
    expect(speakerEmbeddingEndpoints(provider("http://localhost:9292/v1"))).toEqual([
      "http://localhost:9292/v1/tasks/run",
      "http://localhost:9292/audioapi/v1/tasks/run",
    ]);
    expect(speakerEmbeddingEndpoints(provider("http://box:8080"))).toEqual([
      "http://box:8080/tasks/run",
    ]);
    expect(speakerEmbeddingEndpoints(provider("https://api.openai.com/v1", "openai"))).toEqual([]);
  });

  it("is optional: no model means no voice memory", async () => {
    models.target = null;
    await expect(speakerEmbeddingModel("c1")).resolves.toBeNull();
  });
});

describe("embeddingFromTaskResult", () => {
  it("reads the speaker_embedding artifact's float32 payload", () => {
    const vector = embeddingFromTaskResult({
      timing: null,
      artifacts: [
        { id: "other", kind: "custom", payload: "AAAA" },
        { id: "speaker_embedding", kind: "speaker_embedding", payload: payload([0.5, -0.25, 1]) },
      ],
    });
    expect(vector).toEqual([0.5, -0.25, 1]);
  });

  it("finds nothing in a result without one", () => {
    expect(embeddingFromTaskResult({ text: "hello", timing: null })).toBeNull();
    expect(
      embeddingFromTaskResult({ artifacts: [{ kind: "speaker_embedding", payload: "AAA" }] }),
    ).toBeNull();
    expect(embeddingFromTaskResult(null)).toBeNull();
  });
});

describe("embedVoice", () => {
  let server: http.Server;
  let origin = "";
  const seen: string[] = [];
  let directory = "";
  let wav = "";

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push(req.url ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (req.url === "/busy/v1/tasks/run") {
          res.writeHead(429, { "retry-after": "60" });
          res.end("too many requests");
          return;
        }
        if (req.url !== "/audioapi/v1/tasks/run") {
          res.writeHead(404);
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          model: string;
          request: { audio_base64: string };
        };
        expect(body.model).toBe("redimnet2-plus");
        expect(Buffer.from(body.request.audio_base64, "base64").toString()).toBe("voice");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            timing: null,
            artifacts: [
              { id: "speaker_embedding", kind: "speaker_embedding", payload: payload([1, 0]) },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    directory = mkdtempSync(path.join(tmpdir(), "libby-spk-"));
    wav = path.join(directory, "voice.wav");
    writeFileSync(wav, "voice");
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });

  const target = (baseUrl: string) => {
    const resolved: ResolvedAiModel = {
      job: "speaker_embedding",
      provider: provider(baseUrl),
      model: "redimnet2-plus",
      reasoningEffort: null,
      source: "default",
    };
    return { ...resolved, endpoints: speakerEmbeddingEndpoints(resolved.provider) };
  };

  it("falls back to llama-swap's route and returns the vector", async () => {
    await expect(embedVoice(wav, target(`${origin}/v1`))).resolves.toEqual([1, 0]);
    expect(seen).toEqual(["/v1/tasks/run", "/audioapi/v1/tasks/run"]);
  });

  it("gives no embedding, rather than failing, when it can't get one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(embedVoice(wav, target(`${origin}/elsewhere`))).resolves.toBeNull();
    await expect(embedVoice(wav, target("http://127.0.0.1:1/v1"))).resolves.toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("counts a 429 towards the provider's busy hold, and gives up when its wait runs out", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    busy.row = null;
    // No time left to wait: the voice is left to be named by hand.
    await expect(
      embedVoice(wav, target(`${origin}/busy/v1`), undefined, { until: Date.now() }),
    ).resolves.toBeNull();
    // The 429 said when to come back, so the provider is now held for everyone.
    expect(busy.row).toMatchObject({ heldSince: expect.any(Date) });
    busy.row = null;
    warn.mockRestore();
  });

  it("leaves no voice without its embedding because the database went away", async () => {
    busy.error = Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" });
    await expect(embedVoice(wav, target(`${origin}/v1`))).rejects.toBe(busy.error);
    busy.error = null;
  });
});
