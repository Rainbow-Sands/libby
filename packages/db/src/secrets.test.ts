import { afterEach, expect, test } from "vitest";
import { decryptSecret, encryptSecret, secretHint } from "./secrets.ts";

const original = process.env.SECRETS_KEY;
afterEach(() => {
  process.env.SECRETS_KEY = original;
});

test("encrypts and decrypts a key", () => {
  process.env.SECRETS_KEY = "a-long-random-test-secret";
  const stored = encryptSecret("sk-ant-example-1234");
  expect(stored).not.toContain("sk-ant");
  expect(encryptSecret("sk-ant-example-1234")).not.toBe(stored);
  expect(decryptSecret(stored)).toBe("sk-ant-example-1234");
});

test("a changed SECRETS_KEY can't read old keys", () => {
  process.env.SECRETS_KEY = "a-long-random-test-secret";
  const stored = encryptSecret("sk-ant-example-1234");
  process.env.SECRETS_KEY = "another-long-random-secret";
  expect(() => decryptSecret(stored)).toThrow(/SECRETS_KEY may have changed/);
});

test("requires SECRETS_KEY", () => {
  delete process.env.SECRETS_KEY;
  expect(() => encryptSecret("x")).toThrow(/SECRETS_KEY/);
});

test("hints only long keys", () => {
  expect(secretHint("sk-ant-example-7f3a")).toBe("7f3a");
  expect(secretHint("short")).toBeNull();
});
