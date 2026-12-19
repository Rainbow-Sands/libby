import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import type { ResolvedAiModel, SegmentForTranscription } from "@rainbot/db";
import { UnrecoverableTaskError } from "./errors.ts";

vi.mock("@rainbot/db", () => ({
  resolveAiModel: async (): Promise<ResolvedAiModel> => ({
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
  }),
}));

const { transcribeSegment } = await import("./tasks.ts");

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
  vi.useRealTimers();
});

function respond(status: number, headers: Record<string, string> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("nope", { status, statusText: "Error", headers })),
  );
}

test("a 429 is thrown as a retryable error", async () => {
  respond(429);
  const failure = await transcribeSegment(audioPath, ref).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
  expect((failure as Error).message).toContain("429");
});

test("a 429 waits out a short Retry-After before throwing", async () => {
  vi.useFakeTimers();
  respond(429, { "retry-after": "5" });
  let settled = false;
  const attempt = transcribeSegment(audioPath, ref).catch((error: unknown) => {
    settled = true;
    return error;
  });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  const failure = await attempt;
  expect(settled).toBe(true);
  expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
});

test.each([400, 401, 403, 404, 413, 422])("a %i is unrecoverable", async (status) => {
  respond(status);
  await expect(transcribeSegment(audioPath, ref)).rejects.toBeInstanceOf(UnrecoverableTaskError);
});
