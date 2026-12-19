import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import type { ResolvedAiModel, SegmentForTranscription } from "@rainbot/db";
import { ModelNotConfiguredError, UnrecoverableTaskError } from "./errors.ts";

const models = vi.hoisted(() => ({ configured: true }));

vi.mock("@rainbot/db", () => ({
  resolveAiModel: async (): Promise<ResolvedAiModel | null> => (models.configured ? model : null),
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
  models.configured = true;
});

function respond(status: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("nope", { status, statusText: "Error" })),
  );
}

test.each([408, 429, 503])("a %i is thrown as a retryable error", async (status) => {
  respond(status);
  const failure = await transcribeSegment(audioPath, ref).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
  expect((failure as Error).message).toContain(String(status));
});

test.each([400, 401, 403, 404, 413, 422])("a %i is unrecoverable", async (status) => {
  respond(status);
  await expect(transcribeSegment(audioPath, ref)).rejects.toBeInstanceOf(UnrecoverableTaskError);
});

test("a missing model is a ModelNotConfiguredError, so pg-boss retries it", async () => {
  models.configured = false;
  const failure = await transcribeSegment(audioPath, ref).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ModelNotConfiguredError);
  expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
});
