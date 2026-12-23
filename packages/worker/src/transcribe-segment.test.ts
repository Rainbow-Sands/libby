import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import type { AiBusy, ResolvedAiModel, SegmentForTranscription } from "@rainbot/db";
import {
  AiConfigurationError,
  AiServiceUnavailableError,
  TranscriptionServerError,
  UnrecoverableTaskError,
} from "./errors.ts";

const models = vi.hoisted(() => ({
  configured: true,
  target: null as ResolvedAiModel | null,
  busy: null as AiBusy | null,
  // The clip length transcribeSegment measured, and the timeout it gets.
  clipSeconds: undefined as number | null | undefined,
  timeoutSeconds: 1800,
}));

vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  aiRequestTimeoutSeconds: () => 1800,
  transcriptionTimeoutSeconds: (clipSeconds: number | null) => {
    models.clipSeconds = clipSeconds;
    return models.timeoutSeconds;
  },
  resolveAiModel: async (): Promise<ResolvedAiModel | null> =>
    models.configured ? (models.target ?? model) : null,
  getAiOutage: async () => null,
  getAiBusy: async () => models.busy,
  updateAiBusy: async <T>(
    _id: string,
    _job: string,
    change: (current: AiBusy | null) => { next: AiBusy | null; result: T },
  ) => {
    const { next, result } = change(models.busy);
    models.busy = next;
    return result;
  },
}));

const model: ResolvedAiModel = {
  job: "transcription",
  provider: {
    id: "p1",
    name: "Cloud Whisper",
    kind: "openai-compatible",
    baseUrl: "http://whisper.test/v1",
    apiKey: null,
    updatedAt: new Date(0),
  },
  model: "whisper-1",
  reasoningEffort: null,
  source: "default",
};

const { oggCrc } = await import("./clip-length.ts");
const { transcribeSegment, transcriptionModel } = await import("./tasks.ts");
const target = { ...model, endpoint: "http://whisper.test/v1/audio/transcriptions" };

const ref = {
  segmentId: "segment-1",
  campaignId: "campaign-1",
} as SegmentForTranscription;

let directory: string;
let audioPath: string;

beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "transcribe-test-"));
  audioPath = path.join(directory, "clip.ogg");
  writeFileSync(audioPath, "audio");
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

afterEach(() => {
  vi.unstubAllGlobals();
  models.configured = true;
  models.target = null;
  models.busy = null;
  models.clipSeconds = undefined;
  models.timeoutSeconds = 1800;
});

function respond(status: number, body = "nope", headers: Record<string, string> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status, statusText: "Error", headers })),
  );
}

test.each([408, 429, 500])("a lone %i is thrown as a retryable error", async (status) => {
  respond(status);
  const failure = await transcribeSegment(audioPath, ref, target).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
  expect(failure).not.toBeInstanceOf(AiConfigurationError);
  expect((failure as Error).message).toContain(String(status));
  expect(failure).toBeInstanceOf(TranscriptionServerError);
  expect(failure).toMatchObject({ status });
});

test("a second 429 in a row holds the clip as busy, spending no attempt", async () => {
  respond(429, "Too many requests");
  const first = await transcribeSegment(audioPath, ref, target).catch((error: unknown) => error);
  expect(first).not.toBeInstanceOf(AiConfigurationError);
  const second = await transcribeSegment(audioPath, ref, target).catch((error: unknown) => error);
  expect(second).toBeInstanceOf(AiServiceUnavailableError);
  expect(second).toMatchObject({ reason: "transcription_busy", providerId: "p1" });
});

test("a clip held for a busy provider waits before it downloads its audio", async () => {
  respond(429, "Too many requests", { "retry-after": "60" });
  await transcribeSegment(audioPath, ref, target).catch(() => {});
  const fetches = vi.mocked(fetch).mock.calls.length;
  const failure = await transcriptionModel("campaign-1").catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).toMatchObject({ reason: "transcription_busy" });
  expect(vi.mocked(fetch).mock.calls.length).toBe(fetches);
});

test.each([
  ["seconds", "120", 120],
  ["an HTTP date", new Date(Date.now() + 90_000).toUTCString(), 90],
])("a 429 with Retry-After in %s holds the clip at once", async (_form, value, seconds) => {
  respond(429, "Too many requests", { "retry-after": value });
  const failure = await transcribeSegment(audioPath, ref, target).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).toMatchObject({ reason: "transcription_busy" });
  // An HTTP date has whole seconds, so it may land a second either side.
  expect((failure as AiServiceUnavailableError).delaySeconds).toBeGreaterThanOrEqual(seconds - 1);
  expect((failure as AiServiceUnavailableError).delaySeconds).toBeLessThanOrEqual(seconds + 1);
});

test.each([502, 503, 504])(
  "a %i means the service is down, so the clip is held",
  async (status) => {
    respond(status, "Bad Gateway");
    const failure = await transcribeSegment(audioPath, ref, target).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AiServiceUnavailableError);
    expect(failure).toMatchObject({
      reason: "transcription_unreachable",
      providerId: "p1",
      baseUrl: "http://whisper.test/v1",
      delaySeconds: null,
    });
  },
);

test.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"])(
  "a connection that fails with %s means the service is down",
  async (code) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error(`connect ${code}`), { code }),
        });
      }),
    );
    const failure = await transcribeSegment(audioPath, ref, target).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AiServiceUnavailableError);
    expect((failure as Error).message).toContain(code);
  },
);

test("a request the job itself aborted is not an outage", async () => {
  const controller = new AbortController();
  controller.abort();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });
    }),
  );
  const failure = await transcribeSegment(audioPath, ref, target, controller.signal).catch(
    (error: unknown) => error,
  );
  expect(failure).not.toBeInstanceOf(AiConfigurationError);
});

test.each([400, 413, 422])("a %i about the clip is unrecoverable", async (status) => {
  respond(status);
  await expect(transcribeSegment(audioPath, ref, target)).rejects.toBeInstanceOf(
    UnrecoverableTaskError,
  );
});

test.each([
  [501, "transcription_unsupported"],
  [404, "transcription_unsupported"],
  [401, "transcription_refused"],
  [403, "transcription_refused"],
] as const)("a %i is a configuration problem (%s), not a lost clip", async (status, reason) => {
  respond(status, "Not Implemented");
  const failure = await transcribeSegment(audioPath, ref, target).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AiConfigurationError);
  expect(failure).toMatchObject({ reason, provider: "Cloud Whisper", model: "whisper-1" });
  expect((failure as Error).message).toContain(String(status));
});

test("a 400 that says the model cannot transcribe is a configuration problem", async () => {
  respond(400, '{"error":{"message":"This model does not support audio transcription."}}');
  await expect(transcribeSegment(audioPath, ref, target)).rejects.toMatchObject({
    reason: "transcription_unsupported",
  });
});

test("a provider that cannot transcribe at all is a configuration problem", async () => {
  models.target = { ...model, provider: { ...model.provider, kind: "anthropic", name: "Claude" } };
  await expect(transcriptionModel("campaign-1")).rejects.toMatchObject({
    name: "AiConfigurationError",
    reason: "transcription_unsupported",
    provider: "Claude",
  });
});

test("a missing model is a configuration problem, so the clip waits", async () => {
  models.configured = false;
  const failure = await transcriptionModel("campaign-1").catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AiConfigurationError);
  expect(failure).toMatchObject({ reason: "transcription_no_model", provider: null });
});

test("a transcription server slower than the timeout holds the clip as slow", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("Headers Timeout Error"), {
          code: "UND_ERR_HEADERS_TIMEOUT",
        }),
      });
    }),
  );
  const failure = await transcribeSegment(audioPath, ref, target).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).toMatchObject({ reason: "transcription_busy", slow: true, delaySeconds: 60 });
});

// A minimal Ogg Opus file of the given length: an OpusHead page and one audio
// page whose granule position (48 kHz samples) ends there.
function oggPage(granule: bigint, packet: Buffer): Buffer {
  const header = Buffer.alloc(27);
  header.write("OggS", 0, "latin1");
  header.writeBigInt64LE(granule, 6);
  header[26] = 1;
  const page = Buffer.concat([header, Buffer.from([packet.length]), packet]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

function oggOpus(seconds: number): Buffer {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1;
  head[9] = 1;
  return Buffer.concat([oggPage(0n, head), oggPage(BigInt(seconds * 48_000), Buffer.alloc(40, 1))]);
}

test("a clip's timeout comes from its own length, and an unknown length is passed on", async () => {
  respond(200, JSON.stringify({ text: "hi", segments: [{ no_speech_prob: 0.01 }] }));
  const opus = path.join(directory, "twelve-seconds.ogg");
  writeFileSync(opus, oggOpus(12));
  await transcribeSegment(opus, ref, target);
  expect(models.clipSeconds).toBe(12);

  await transcribeSegment(audioPath, ref, target);
  expect(models.clipSeconds).toBeNull();
});

test("text without segments to judge by counts, and only judged silence is dropped", async () => {
  for (const segments of [[], null, undefined]) {
    respond(200, JSON.stringify({ text: " real words ", segments }));
    expect(await transcribeSegment(audioPath, ref, target)).toMatchObject({
      text: "real words",
      noSpeechProb: 0,
    });
    respond(200, JSON.stringify({ text: " ", segments }));
    expect(await transcribeSegment(audioPath, ref, target)).toBeNull();
  }
  const silent = { no_speech_prob: 0.95, avg_logprob: -2 };
  respond(200, JSON.stringify({ text: "Thank you.", segments: [silent] }));
  expect(await transcribeSegment(audioPath, ref, target)).toBeNull();
});

test("a whisper server that takes the clip and never answers is slow after the clip's timeout", async () => {
  // Before clips had their own timeout this waited background work's half
  // hour, and the test would time out.
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer(() => {});
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    models.timeoutSeconds = 0.3;
    const started = Date.now();
    const failure = await transcribeSegment(audioPath, ref, {
      ...target,
      endpoint: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AiServiceUnavailableError);
    expect(failure).toMatchObject({ reason: "transcription_busy", slow: true });
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 10_000);
