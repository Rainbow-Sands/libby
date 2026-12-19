import { describe, expect, it } from "vitest";
import { rememberPassedTest, takePassedTest, type ProviderConnection } from "./provider-tests.ts";

const connection: ProviderConnection = {
  kind: "openai-compatible",
  baseUrl: "http://llama-swap:8080/v1",
  apiKey: "secret",
};
const checkedAt = new Date("2026-12-18T12:00:00Z");
const now = checkedAt.getTime() + 60_000;

describe("passed provider tests", () => {
  it("hands back a test of the same details once, with its own time", () => {
    rememberPassedTest("admin:p1", connection, { checkedAt, models: ["qwen"] }, now);
    expect(takePassedTest("admin:p1", { ...connection }, now)).toEqual({
      checkedAt,
      models: ["qwen"],
    });
    expect(takePassedTest("admin:p1", connection, now)).toBeNull();
  });

  it.each<[string, string, ProviderConnection]>([
    ["another key", "admin:p2", { ...connection, apiKey: "other" }],
    ["no key", "admin:p2", { ...connection, apiKey: null }],
    ["another base URL", "admin:p2", { ...connection, baseUrl: "http://elsewhere/v1" }],
    ["another kind", "admin:p2", { ...connection, kind: "openai" }],
    ["another provider", "admin:p3", connection],
  ])("doesn't count for %s", (_, scope, details) => {
    rememberPassedTest("admin:p2", connection, { checkedAt, models: [] }, now);
    expect(takePassedTest(scope, details, now)).toBeNull();
  });

  it("forgets a test after half an hour", () => {
    rememberPassedTest("admin:p4", connection, { checkedAt, models: [] }, now);
    expect(takePassedTest("admin:p4", connection, checkedAt.getTime() + 31 * 60_000)).toBeNull();
  });
});
