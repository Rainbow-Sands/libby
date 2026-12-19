import { APICallError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import { CHAT_REPLIES, chatErrorMessage } from "./answer.ts";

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

  it("points an admin at the provider's key when it is refused", () => {
    expect(chatErrorMessage(apiError(401))).toMatch(/API key/);
  });

  it("gives a short general reply otherwise", () => {
    expect(chatErrorMessage(apiError(500))).toMatch(/couldn't reach my model/);
    expect(chatErrorMessage(new Error("socket hang up"))).toMatch(/couldn't reach my model/);
  });
});

describe("CHAT_REPLIES", () => {
  it("speaks as Libby and never sends people off to an admin", () => {
    for (const reply of Object.values(CHAT_REPLIES)) {
      expect(reply).not.toMatch(/\b(an|your|the) admin\b/i);
      expect(reply).toMatch(/\b(I|I'm|my|me)\b/);
    }
  });
});
