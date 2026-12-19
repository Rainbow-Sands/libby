import { APICallError, RetryError } from "ai";
import { describe, expect, it, vi } from "vitest";
import { answerCampaignQuestion, chatErrorMessage } from "./answer.ts";
import { CHAT_REPLIES, chatReplyForError } from "./replies.ts";

// The Discord path's model: a mock whose every call fails with `chat.error`.
const chat = vi.hoisted(() => ({ calls: 0, error: null as Error | null }));

vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  getCampaignAccess: vi.fn(async () => ({ canAccess: true })),
}));

vi.mock("./load.ts", async () => {
  const { MockLanguageModelV4 } = await import("ai/test");
  return {
    loadCampaignChat: vi.fn(async () => ({
      ok: true,
      chat: {
        model: {
          model: new MockLanguageModelV4({
            doGenerate: async () => {
              chat.calls++;
              throw chat.error;
            },
          }),
          providerOptions: undefined,
          temperature: undefined,
        },
        system: [],
        campaignName: "The Stacks",
        cast: [],
        sessions: [],
        times: "discord",
        loadSession: async () => null,
        loadSearchMaterial: async () => new Map(),
      },
    })),
  };
});

function headersTimeout(): APICallError {
  return new APICallError({
    message: "Cannot connect to API: Headers Timeout Error",
    url: "https://example.test/v1/messages",
    requestBodyValues: {},
    cause: new TypeError("fetch failed", {
      cause: Object.assign(new Error("Headers Timeout Error"), {
        code: "UND_ERR_HEADERS_TIMEOUT",
      }),
    }),
    isRetryable: true,
  });
}

function apiError(statusCode: number): APICallError {
  return new APICallError({
    message: `HTTP ${statusCode}`,
    url: "https://example.test/v1/messages",
    requestBodyValues: {},
    statusCode,
  });
}

describe("chatErrorMessage", () => {
  it("asks for patience on a rate limit, even after retries", () => {
    const retried = new RetryError({
      message: "Failed after 3 attempts",
      reason: "maxRetriesExceeded",
      errors: [apiError(429), apiError(429)],
    });
    expect(chatErrorMessage(apiError(429))).toMatch(/minute/);
    expect(chatErrorMessage(retried)).toMatch(/minute/);
  });

  it("names the provider's key when it is refused", () => {
    expect(chatErrorMessage(apiError(401))).toMatch(/API key/);
  });

  it("says her AI service is too slow when the model outlasts the chat timeout", () => {
    const timedOut = headersTimeout();
    expect(chatErrorMessage(timedOut)).toBe(CHAT_REPLIES.slow);
    expect(CHAT_REPLIES.slow).toMatch(/too slowly/);
    expect(CHAT_REPLIES.slow).toMatch(/try again/i);
  });

  it("gives a short general reply otherwise", () => {
    expect(chatErrorMessage(apiError(500))).toMatch(/couldn't reach my model/);
    expect(chatErrorMessage(new Error("socket hang up"))).toMatch(/couldn't reach my model/);
  });
});

describe("answerCampaignQuestion", () => {
  it("doesn't try a slow model again on Discord, and says it was too slow", async () => {
    // The AI SDK retries a retryable failure twice by default, each waiting
    // out the chat timeout again.
    vi.spyOn(console, "error").mockImplementation(() => {});
    chat.calls = 0;
    chat.error = headersTimeout();
    const answer = await answerCampaignQuestion({
      campaignId: "campaign-1",
      userId: "user-1",
      messages: [{ role: "user", content: "Who is Bramble?" }],
    });
    expect(answer).toEqual({ ok: false, message: CHAT_REPLIES.slow });
    expect(chat.calls).toBe(1);
  });
});

describe("CHAT_REPLIES", () => {
  it("speaks as Libby and never sends people off to an admin", () => {
    for (const reply of Object.values(CHAT_REPLIES)) {
      expect(reply).not.toMatch(/admin|libby team|notified/i);
      expect(reply).toMatch(/\b(I|I'm|my|me)\b/);
    }
  });
});

describe("chatReplyForError", () => {
  it("shows the reply for an error response's code", () => {
    const body = JSON.stringify({ code: "noModel", message: "ignored" });
    expect(chatReplyForError(new Error(body))).toBe(CHAT_REPLIES.noModel);
  });

  it("shows a stream error that is one of Libby's replies", () => {
    expect(chatReplyForError(new Error(CHAT_REPLIES.rateLimited))).toBe(CHAT_REPLIES.rateLimited);
  });

  it.each([
    ["a network failure", "Failed to fetch"],
    ["a raw provider error", "401 invalid x-api-key sk-ant-secret-value"],
    ["an unknown code", JSON.stringify({ code: "toString", message: "sk-ant-secret" })],
    ["a body without a code", JSON.stringify({ message: "Internal Error" })],
    ["a JSON value that isn't an object", "null"],
  ])("falls back to Libby's general reply for %s", (_name, message) => {
    expect(chatReplyForError(new Error(message))).toBe(CHAT_REPLIES.unknown);
  });

  it("falls back when there is no error to read", () => {
    expect(chatReplyForError(undefined)).toBe(CHAT_REPLIES.unknown);
  });
});
