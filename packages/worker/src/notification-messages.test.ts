import { expect, test } from "vitest";
import { sessionMessage, sessionMessageNonce, sessionUrl } from "./notification-messages.ts";

test("links to the session page whatever the outcome", () => {
  const url = sessionUrl("https://libby.example/", "camp 1", "sess/2");
  expect(url).toBe("https://libby.example/campaigns/camp%201/sessions/sess%2F2");
  expect(sessionMessage("ready", url)).toBe(`The session recap is ready: ${url}`);
  expect(sessionMessage("failed", url)).toBe(
    "Libby couldn't finish transcribing or writing up this session and is looking into it.\n" +
      `Session page: ${url}`,
  );
});

test("a failure notice is not deduplicated against the recap link", () => {
  expect(sessionMessageNonce("ready", "s1")).toBe(sessionMessageNonce("ready", "s1"));
  expect(sessionMessageNonce("failed", "s1")).toBe(sessionMessageNonce("failed", "s1"));
  expect(sessionMessageNonce("failed", "s1")).not.toBe(sessionMessageNonce("ready", "s1"));
  expect(sessionMessageNonce("failed", "s1")).toHaveLength(25);
});

test("a recap link after a failure notice says Libby finished it after all", () => {
  const url = "https://libby.example/campaigns/c/sessions/s";
  expect(sessionMessage("recovered", url, "The Sunken Vault")).toBe(
    `Libby finished the recap for “The Sunken Vault” after all: ${url}`,
  );
  expect(sessionMessage("recovered", url, null)).toBe(
    `Libby finished the recap for this session after all: ${url}`,
  );
  // Either wording is the same recap link, so Discord drops a repeat of it.
  expect(sessionMessageNonce("recovered", "s1")).toBe(sessionMessageNonce("ready", "s1"));
});
