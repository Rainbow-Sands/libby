import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { AiBusy, ResolvedAiModel } from "@rainbot/db";
import { AiServiceUnavailableError, UnrecoverableTaskError } from "./errors.ts";

// Recap inference against a real local HTTP server, so the AI SDK's own error
// handling is what gets classified.
const models = vi.hoisted(() => ({ baseUrl: "", busy: null as AiBusy | null }));

vi.mock("@rainbot/db", () => ({
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  resolveAiModel: async (): Promise<ResolvedAiModel> => ({
    job: "recaps",
    provider: {
      id: "p1",
      name: "Home GPU",
      kind: "openai-compatible",
      baseUrl: models.baseUrl,
      apiKey: null,
      updatedAt: new Date(0),
    },
    model: "qwen",
    reasoningEffort: null,
    source: "default",
  }),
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

const { generateTitle } = await import("./tasks.ts");

let server: http.Server;
let status = 503;
let headers: Record<string, string> = {};
let body: string | null = null;
let serverUrl = "";

beforeAll(async () => {
  server = http.createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(body ?? JSON.stringify({ error: { message: `status ${status}` } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => server.close());

beforeEach(() => {
  models.busy = null;
  headers = {};
  body = null;
});

async function title(): Promise<unknown> {
  return generateTitle("campaign-1", "A recap.").catch((error: unknown) => error);
}

test.each([502, 503, 504])("a %i from the recaps provider holds the work", async (code) => {
  status = code;
  models.baseUrl = serverUrl;
  const failure = await title();
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).toMatchObject({ reason: "recaps_unreachable", providerId: "p1" });
});

test("a refused connection holds the work", async () => {
  const closed = http.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  models.baseUrl = `http://127.0.0.1:${port}/v1`;

  const failure = await title();
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  expect((failure as Error).message).toContain("Home GPU/qwen");
});

test("a lone 429 stays an ordinary retry, and a second one holds the work as busy", async () => {
  status = 429;
  models.baseUrl = serverUrl;
  const first = await title();
  expect(first).toBeInstanceOf(Error);
  expect(first).not.toBeInstanceOf(AiServiceUnavailableError);
  expect(first).not.toBeInstanceOf(UnrecoverableTaskError);
  expect(models.busy).toMatchObject({ strikes: 1, heldSince: null });

  const second = await title();
  expect(second).toBeInstanceOf(AiServiceUnavailableError);
  expect(second).toMatchObject({ reason: "recaps_busy", providerId: "p1", delaySeconds: 15 });
});

test("a 429 with Retry-After holds the work at once, for as long as it says", async () => {
  status = 429;
  headers = { "retry-after": "40" };
  models.baseUrl = serverUrl;
  const failure = await title();
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).toMatchObject({ reason: "recaps_busy", delaySeconds: 40 });
});

test("a 429 for a spent quota stays an ordinary retry", async () => {
  status = 429;
  headers = { "retry-after": "40" };
  body = JSON.stringify({
    error: { message: "You exceeded your quota", code: "insufficient_quota" },
  });
  models.baseUrl = serverUrl;
  for (let attempt = 0; attempt < 2; attempt++) {
    const failure = await title();
    expect(failure).not.toBeInstanceOf(AiServiceUnavailableError);
  }
  expect(models.busy).toBeNull();
});

test("an answer to a request sent after the 429 clears the strike", async () => {
  status = 429;
  models.baseUrl = serverUrl;
  await title();
  expect(models.busy).not.toBeNull();
  status = 400;
  await title();
  expect(models.busy).toBeNull();
});

test("a 500 stays an ordinary retry", async () => {
  status = 500;
  models.baseUrl = serverUrl;
  const failure = await title();
  expect(failure).not.toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
});

test("the provider's own error reaches the classifier, not the SDK's generic one", async () => {
  status = 400;
  models.baseUrl = serverUrl;
  const failure = await title();
  expect(failure).toBeInstanceOf(UnrecoverableTaskError);
  expect((failure as Error).message).toContain("(400)");
});
