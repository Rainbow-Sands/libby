import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { ResolvedAiModel } from "@rainbot/db";
import { AiServiceUnavailableError, UnrecoverableTaskError } from "./errors.ts";

// Recap inference against a real local HTTP server, so the AI SDK's own error
// handling is what gets classified.
const models = vi.hoisted(() => ({ baseUrl: "" }));

vi.mock("@rainbot/db", () => ({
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
}));

const { generateTitle } = await import("./tasks.ts");

let server: http.Server;
let status = 503;
let serverUrl = "";

beforeAll(async () => {
  server = http.createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: `status ${status}` } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => server.close());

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

test("a 429 stays an ordinary retry", async () => {
  status = 429;
  models.baseUrl = serverUrl;
  const failure = await title();
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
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
