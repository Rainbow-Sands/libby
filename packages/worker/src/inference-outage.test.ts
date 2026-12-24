import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { errorForLog, type AiBusy, type ResolvedAiModel } from "@rainbot/db";
import {
  AiServiceUnavailableError,
  ContextOverflowError,
  UnrecoverableTaskError,
} from "./errors.ts";

// Recap inference against a real local HTTP server, so the AI SDK's own error
// handling is what gets classified.
const models = vi.hoisted(() => ({
  baseUrl: "",
  busy: null as AiBusy | null,
  timeoutSeconds: 1800,
  earlierTitles: [] as string[],
  titlesFor: null as string | null,
}));

vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  // The real schema, for a structured request; world.ts needs no database.
  aliasReferencesSchema: (await import("../../db/src/world.ts")).aliasReferencesSchema,
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  aiRequestTimeoutSeconds: () => models.timeoutSeconds,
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
  listEarlierSessionTitles: async (sessionId: string) => {
    models.titlesFor = sessionId;
    return models.earlierTitles;
  },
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

const { findAliasReferences, generateTitle } = await import("./tasks.ts");

let server: http.Server;
let status = 503;
let headers: Record<string, string> = {};
let body: string | null = null;
let requested: string | null = null;
let serverUrl = "";
// A slow model server: milliseconds before the response headers, and the
// streamed answer, which pauses for `stall` milliseconds after its first chunk.
let slow: { headersAfter: number; stall: number } | null = null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function chunk(delta: Record<string, string>, finish: string | null = null): string {
  const data = {
    id: "c1",
    object: "chat.completion.chunk",
    created: 0,
    model: "qwen",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  return `data: ${JSON.stringify(data)}\n\n`;
}

async function answerSlowly(response: http.ServerResponse, timing: NonNullable<typeof slow>) {
  await sleep(timing.headersAfter);
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(chunk({ role: "assistant", content: "The Mirror" }));
  await sleep(timing.stall);
  if (response.destroyed) return;
  response.write(chunk({ content: " Road" }));
  response.write(chunk({}, "stop"));
  response.end("data: [DONE]\n\n");
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    let sent = "";
    request.on("data", (part: Buffer) => (sent += part.toString()));
    request.on("end", () => (requested = sent));
    if (slow) {
      void answerSlowly(response, slow);
      return;
    }
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(body ?? JSON.stringify({ error: { message: `status ${status}` } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => server.close());

beforeEach(() => {
  models.busy = null;
  models.timeoutSeconds = 1800;
  headers = {};
  body = null;
  slow = null;
  requested = null;
  models.earlierTitles = [];
  models.titlesFor = null;
});

async function title(): Promise<unknown> {
  return generateTitle("campaign-1", "session-1", "A recap.").catch((error: unknown) => error);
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

// llama.cpp's answer to a prompt bigger than its context.
const LLAMA_CPP_CONTEXT_OVERFLOW = JSON.stringify({
  error: {
    code: 400,
    message: "the request exceeds the available context size, try increasing it",
    type: "exceed_context_size_error",
    n_prompt_tokens: 75528,
    n_ctx: 32768,
  },
});

test("a request too big for the model's context fails at once, naming the model and sizes", async () => {
  status = 400;
  body = LLAMA_CPP_CONTEXT_OVERFLOW;
  models.baseUrl = serverUrl;
  const failure = await title();
  expect(failure).toBeInstanceOf(ContextOverflowError);
  // Unrecoverable: the run fails rather than retrying the same request.
  expect(failure).toBeInstanceOf(UnrecoverableTaskError);
  expect(failure).toMatchObject({
    model: "Home GPU/qwen",
    contextTokens: 32768,
    requestTokens: 75528,
  });
  expect((failure as Error).message).toBe(
    "Context overflow on Home GPU/qwen: the request needed 75528 tokens and the model's context holds 32768. Provider said (400): the request exceeds the available context size, try increasing it",
  );
});

test("a structured request too big for the model's context fails the same way", async () => {
  status = 400;
  body = LLAMA_CPP_CONTEXT_OVERFLOW;
  models.baseUrl = serverUrl;
  const page = {
    id: "page-1",
    slug: "marla",
    kind: "npc",
    content: { name: "Marla", aliases: ["the Captain"] },
  };
  const failure = await findAliasReferences("campaign-1", [page] as unknown as Parameters<
    typeof findAliasReferences
  >[1]).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ContextOverflowError);
  expect(failure).toMatchObject({ contextTokens: 32768, requestTokens: 75528 });
});

// Both forms of an answer the AI library quotes in its errors.
test.each([
  ["isn't JSON", "Marla betrayed the party", /does not match the schema\. The start of it/],
  ["has another shape", '{"told":"Marla betrayed the party"}', /does not match the schema: ./],
])("a structured answer that %s stays out of the log", async (_what, answer, said) => {
  status = 200;
  headers = { "content-type": "text/event-stream" };
  body = chunk({ role: "assistant", content: answer }) + chunk({}, "stop") + "data: [DONE]\n\n";
  models.baseUrl = serverUrl;
  const page = {
    id: "page-1",
    slug: "marla",
    kind: "npc",
    content: { name: "M", aliases: ["the Captain"] },
  };
  const failure = (await findAliasReferences("campaign-1", [page] as unknown as Parameters<
    typeof findAliasReferences
  >[1]).catch((error: unknown) => error)) as Error;
  expect(failure).toBeInstanceOf(UnrecoverableTaskError);
  expect(errorForLog(failure)).toMatch(said);
  expect(errorForLog(failure)).toContain("\n    at ");
  expect(errorForLog(failure)).not.toContain("betrayed");
  // For admins, as before.
  if (!answer.startsWith("{")) expect(failure.message).toContain(answer);
});

test("the AI library's own errors are logged without the answer", async () => {
  const { JSONParseError, NoObjectGeneratedError, TypeValidationError } = await import("ai");
  const text = '"Marla betrayed the party';
  let cause: unknown;
  try {
    JSON.parse(`${text} x`.slice(1));
  } catch (error) {
    cause = error;
  }
  const parse = new JSONParseError({ text, cause });
  const errors = [
    parse,
    new TypeValidationError({ value: { text }, cause }),
    new NoObjectGeneratedError({ message: "none", text, cause: parse } as never),
    new Error(`asked again: ${parse.message}`, { cause: parse }),
  ];
  for (const error of errors) {
    expect(errorForLog(error)).not.toMatch(/Marla|betrayed/);
    expect(errorForLog(error)).toMatch(/JSON parsing failed|Type validation failed/);
  }
});

test("an overflow a proxy relays as a 503 fails at once rather than holding the work", async () => {
  status = 503;
  body = LLAMA_CPP_CONTEXT_OVERFLOW;
  models.baseUrl = serverUrl;
  const failure = await title();
  expect(failure).toBeInstanceOf(ContextOverflowError);
  expect(failure).not.toBeInstanceOf(AiServiceUnavailableError);
});

test("an OpenAI-style context_length_exceeded fails the same way", async () => {
  status = 400;
  body = JSON.stringify({
    error: {
      message:
        "This model's maximum context length is 8192 tokens. However, your messages resulted in 9001 tokens.",
      type: "invalid_request_error",
      code: "context_length_exceeded",
    },
  });
  models.baseUrl = serverUrl;
  const failure = await title();
  expect(failure).toBeInstanceOf(ContextOverflowError);
  expect(failure).toMatchObject({ contextTokens: 8192, requestTokens: 9001 });
});

// AI_REQUEST_TIMEOUT_SECONDS reaches the provider's requests: an answer slower
// than undici's own timeouts would allow goes through when the configured
// timeout is longer, and one slower than the configured timeout is a slow
// provider, held without spending an attempt. undici checks its timeouts
// about every half second, hence the margins.
test("a model that answers within the configured timeout gets its answer through", async () => {
  models.baseUrl = serverUrl;
  models.timeoutSeconds = 2;
  slow = { headersAfter: 400, stall: 400 };
  await expect(generateTitle("campaign-1", "session-1", "A recap.")).resolves.toBe(
    "The Mirror Road",
  );
});

test("no headers within the configured timeout holds the work as slow", async () => {
  models.baseUrl = serverUrl;
  models.timeoutSeconds = 0.5;
  slow = { headersAfter: 2500, stall: 0 };
  const failure = await title();
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).toMatchObject({
    reason: "recaps_busy",
    slow: true,
    delaySeconds: 60,
    providerId: "p1",
  });
  expect((failure as Error).message).toContain("Home GPU/qwen was slow to answer");
  // A slow provider is not a busy one: nothing is recorded for other work.
  expect(models.busy).toBeNull();
});

test("a stream that stalls after its headers still ends a busy period", async () => {
  models.baseUrl = serverUrl;
  status = 429;
  await title();
  expect(models.busy).not.toBeNull();
  models.timeoutSeconds = 0.5;
  slow = { headersAfter: 0, stall: 2500 };
  const failure = await title();
  expect(failure).toMatchObject({ slow: true });
  expect(models.busy).toBeNull();
});

test("a stream that stalls longer than the configured timeout holds the work as slow", async () => {
  models.baseUrl = serverUrl;
  models.timeoutSeconds = 0.5;
  slow = { headersAfter: 0, stall: 2500 };
  const failure = await title();
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  expect(failure).toMatchObject({ reason: "recaps_busy", slow: true });
});

test("the title request carries the session's earlier titles", async () => {
  status = 500;
  models.baseUrl = serverUrl;
  models.earlierTitles = ["The Lantern in the Fog", "Arrival"];
  await title();
  expect(models.titlesFor).toBe("session-1");
  const messages = (JSON.parse(requested!) as { messages: { content: string }[] }).messages;
  expect(messages.at(-1)!.content).toContain(
    "<earlier_titles>\n- The Lantern in the Fog\n- Arrival\n</earlier_titles>",
  );
});
