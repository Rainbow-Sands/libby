import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { sessionLedgerSchema, type ResolvedAiModel, type SessionLedger } from "@rainbot/db";
import { completeObject } from "./summarization-inference.ts";

const requests: Record<string, any>[] = [];
let reply = "";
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
      res.write(
        `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: reply } }] })}\n\n`,
      );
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
