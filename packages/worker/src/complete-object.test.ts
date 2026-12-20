import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { sessionLedgerSchema, type ResolvedAiModel, type SessionLedger } from "@rainbot/db";
import { completeObject } from "./summarization-inference.ts";

const requests: Record<string, any>[] = [];
let reply = "";
// The reply is streamed in pieces of this many characters; 0 sends it whole.
let chunkSize = 0;
let server: Server;
let baseUrl = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = { id: "1", object: "chat.completion.chunk", created: 0, model: "qwen" };
      const size = chunkSize || reply.length;
      for (let at = 0; at < reply.length; at += size) {
        const content = reply.slice(at, at + size);
        res.write(
          `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content } }] })}\n\n`,
        );
      }
      res.write(
        `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => server.close());

const schema = sessionLedgerSchema;
const ledger: SessionLedger = {
  events: [{ at: "0:01:00", summary: "The party reached Hollowmere." }],
  entities: [],
  loot: [],
  threads: [],
  quotes: [],
  rulings: [],
  uncertainties: [],
  leftOff: "At the cellar door.",
  gmNotes: [],
};

function target(): ResolvedAiModel {
  return {
    job: "recaps",
    provider: {
      id: "p1",
      name: "Home GPU",
      kind: "openai-compatible",
      baseUrl,
      apiKey: null,
      updatedAt: new Date(0),
    },
    model: "qwen",
    reasoningEffort: null,
    source: "default",
  };
}

test("OpenAI-compatible providers get the JSON schema as response_format and in the prompt", async () => {
  reply = JSON.stringify(ledger);
  const result = await completeObject(target(), "prompt", "system", schema, "session_ledger");
  expect(result.object).toEqual(ledger);

  const request = requests.at(-1)!;
  expect(request.response_format.type).toBe("json_schema");
  expect(request.response_format.json_schema.name).toBe("session_ledger");
  expect(request.response_format.json_schema.schema.properties.events.items.required).toEqual([
    "at",
    "summary",
  ]);
  expect(request.messages[0].role).toBe("system");
  expect(request.messages[0].content).toContain('"summary"');
});

test("a response with the wrong field names fails validation", async () => {
  reply = JSON.stringify({ ...ledger, events: [{ time: "0:01:00", text: "Hello" }] });
  await expect(
    completeObject(target(), "prompt", "system", schema, "session_ledger"),
  ).rejects.toThrow();
});

test("a long streamed response is not parsed again for every piece", async () => {
  // A four-hour session's ledger is tens of thousands of tokens. Reparsing
  // everything received so far on each token is quadratic: in the soak test
  // the worker grew to over 850 MB during one world update.
  reply = JSON.stringify({
    ...ledger,
    events: Array.from({ length: 200 }, (_, index) => ({
      at: `1:${String(index % 60).padStart(2, "0")}:00`,
      summary: `Event ${index}: the party argued with Captain Rusk about the drowned bell.`,
    })),
  });
  chunkSize = 4;
  const pieces = Math.ceil(reply.length / chunkSize);
  const parse = vi.spyOn(JSON, "parse");
  try {
    const result = await completeObject(target(), "prompt", "system", schema, "session_ledger");
    expect(result.object.events).toHaveLength(200);
    expect(pieces).toBeGreaterThan(4000);
    // Leaving out the request and each piece's event, the reply should be
    // parsed about once; reparsing the response so far on every piece would
    // parse about pieces × length / 2 characters.
    const parsed = parse.mock.calls
      .map(([text]) => String(text))
      .filter((text) => !text.includes('"chat.completion.chunk"') && !text.includes('"messages"'))
      .reduce((total, text) => total + text.length, 0);
    expect(parsed).toBeLessThan(reply.length * 5);
  } finally {
    parse.mockRestore();
    chunkSize = 0;
  }
});
