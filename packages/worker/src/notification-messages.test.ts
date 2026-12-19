import { expect, test } from "vitest";
import { sessionMessage, sessionMessageNonce, sessionUrl } from "./notification-messages.ts";

test("links to the session page whatever the outcome", () => {
  const url = sessionUrl("https://libby.example/", "camp 1", "sess/2");
  expect(url).toBe("https://libby.example/campaigns/camp%201/sessions/sess%2F2");
  expect(sessionMessage("ready", url)).toBe(`The session recap is ready: ${url}`);
  expect(sessionMessage("failed", url)).toBe(
    "Libby couldn't finish transcribing or writing up this session and is looking into it.\n" +
      `The session page has the details: ${url}`,
  );
});

test("a failure notice is not deduplicated against the recap link", () => {
  expect(sessionMessageNonce("ready", "s1")).toBe(sessionMessageNonce("ready", "s1"));
  expect(sessionMessageNonce("failed", "s1")).toBe(sessionMessageNonce("failed", "s1"));
  expect(sessionMessageNonce("failed", "s1")).not.toBe(sessionMessageNonce("ready", "s1"));
  expect(sessionMessageNonce("failed", "s1")).toHaveLength(25);
});
