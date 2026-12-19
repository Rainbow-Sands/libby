import { APICallError } from "ai";
import { describe, expect, it } from "vitest";
import { contextOverflow } from "./context-overflow.ts";

function rejected(statusCode: number, message: string, responseBody: string): APICallError {
  return new APICallError({
    message,
    url: "http://model.test/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    responseBody,
    isRetryable: statusCode >= 500,
  });
}

describe("contextOverflow", () => {
  it("reads llama.cpp's 400 and the sizes in its body", () => {
    const body = JSON.stringify({
      error: {
        code: 400,
        message: "the request exceeds the available context size, try increasing it",
        type: "exceed_context_size_error",
        n_prompt_tokens: 75528,
        n_ctx: 32768,
      },
    });
    expect(
      contextOverflow(
        rejected(400, "the request exceeds the available context size, try increasing it", body),
      ),
    ).toEqual({ contextTokens: 32768, requestTokens: 75528 });
  });

  it("knows the other providers' shapes", () => {
    const cases: [
      string,
      string,
      { contextTokens: number | null; requestTokens: number | null },
    ][] = [
      [
        "This model's maximum context length is 8192 tokens. However, your messages resulted in 9001 tokens. Please reduce the length of the messages.",
        JSON.stringify({
          error: { code: "context_length_exceeded", type: "invalid_request_error" },
        }),
        { contextTokens: 8192, requestTokens: 9001 },
      ],
      [
        "Your input exceeds the context window of this model. Please adjust your input and try again.",
        JSON.stringify({ error: { code: "context_length_exceeded" } }),
        { contextTokens: null, requestTokens: null },
      ],
      [
        "prompt is too long: 210000 tokens > 200000 maximum",
        JSON.stringify({ type: "error", error: { type: "invalid_request_error" } }),
        { contextTokens: 200000, requestTokens: 210000 },
      ],
      [
        "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
        "{}",
        { contextTokens: 1048576, requestTokens: 1200000 },
      ],
      [
        "Prompt contains 140000 tokens and 0 draft tokens, too large for model with 131072 maximum context length",
        "{}",
        { contextTokens: 131072, requestTokens: 140000 },
      ],
      [
        "Requested tokens (40000) exceed context window of 32768",
        "{}",
        { contextTokens: 32768, requestTokens: 40000 },
      ],
      [
        "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (8000 in the messages, 1000 in the completion).",
        "{}",
        { contextTokens: 8192, requestTokens: 8000 },
      ],
      [
        "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
        "{}",
        { contextTokens: 8192, requestTokens: null },
      ],
      [
        "Input is too long for requested model.",
        "{}",
        { contextTokens: null, requestTokens: null },
      ],
      [
        "Bad Request",
        JSON.stringify({ error: { code: "context_length_exceeded", message: "too long" } }),
        { contextTokens: null, requestTokens: null },
      ],
    ];
    for (const [message, body, sizes] of cases) {
      expect(contextOverflow(rejected(400, message, body)), message).toEqual(sizes);
    }
  });

  it("reads a plain error or message too", () => {
    expect(contextOverflow(new Error("the request exceeds the available context size"))).toEqual({
      contextTokens: null,
      requestTokens: null,
    });
    expect(contextOverflow("maximum context length is 4096 tokens")).toMatchObject({
      contextTokens: 4096,
    });
  });

  it("reads a stream's error event object", () => {
    expect(
      contextOverflow({
        error: { message: "the request exceeds the available context size", n_ctx: 4096 },
      }),
    ).toEqual({ contextTokens: 4096, requestTokens: null });
  });

  it("leaves every other failure alone", () => {
    for (const error of [
      rejected(400, "Invalid 'messages[0].role'", "{}"),
      rejected(400, "Input is too long: the image must be under 20 MB", "{}"),
      rejected(401, "Incorrect API key provided", "{}"),
      rejected(429, "Rate limit reached for requests", "{}"),
      rejected(500, "internal error", ""),
      new Error("fetch failed"),
      null,
      undefined,
    ]) {
      expect(contextOverflow(error)).toBeNull();
    }
  });
});
