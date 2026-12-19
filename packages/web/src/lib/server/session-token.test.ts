import { createHmac } from "node:crypto";
import { expect, test } from "vitest";
import { SESSION_MAX_AGE_SECONDS, signSessionToken, verifySessionToken } from "./session-token.ts";

const secret = "a-long-random-test-secret";
const user = { id: "123", username: "Tester" };
const now = Date.UTC(2026, 0, 1);

function forge(body: unknown, key = secret): string {
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
}

function decode(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"));
}

test("signs iat and an exp matching the cookie maxAge", () => {
  const body = decode(signSessionToken(user, secret, now));
  expect(body).toEqual({
    ...user,
    iat: now / 1000,
    exp: now / 1000 + SESSION_MAX_AGE_SECONDS,
  });
});

test("verifies a fresh token and returns only the user", () => {
  const token = signSessionToken(user, secret, now);
  expect(verifySessionToken(token, secret, now)).toEqual(user);
  expect(verifySessionToken(token, secret, now + 1000 * (SESSION_MAX_AGE_SECONDS - 1))).toEqual(
    user,
  );
});

test("rejects an expired token", () => {
  const token = signSessionToken(user, secret, now);
  expect(verifySessionToken(token, secret, now + 1000 * SESSION_MAX_AGE_SECONDS)).toBeNull();
  expect(verifySessionToken(token, secret, now + 1000 * 60 * 60 * 24 * 365)).toBeNull();
});

test("rejects a validly signed token without exp", () => {
  expect(verifySessionToken(forge(user), secret, now)).toBeNull();
  expect(verifySessionToken(forge({ ...user, exp: "never" }), secret, now)).toBeNull();
  expect(verifySessionToken(forge({ ...user, exp: null }), secret, now)).toBeNull();
});

test("rejects a token with a tampered payload", () => {
  const token = signSessionToken(user, secret, now);
  const signature = token.split(".")[1];
  const longer = Buffer.from(
    JSON.stringify({ ...decode(token), exp: now / 1000 + 10 * SESSION_MAX_AGE_SECONDS }),
  ).toString("base64url");
  expect(verifySessionToken(`${longer}.${signature}`, secret, now)).toBeNull();
  const other = Buffer.from(JSON.stringify({ ...decode(token), id: "999" })).toString("base64url");
  expect(verifySessionToken(`${other}.${signature}`, secret, now)).toBeNull();
});

test("rejects a tampered or foreign signature", () => {
  const token = signSessionToken(user, secret, now);
  const [payload, signature] = token.split(".");
  const flipped = (signature!.startsWith("A") ? "B" : "A") + signature!.slice(1);
  expect(verifySessionToken(`${payload}.${flipped}`, secret, now)).toBeNull();
  expect(verifySessionToken(token, "another-long-random-secret", now)).toBeNull();
  expect(
    verifySessionToken(forge({ ...decode(token) }, "another-long-random-secret"), secret, now),
  ).toBeNull();
});

test("rejects malformed tokens", () => {
  const token = signSessionToken(user, secret, now);
  expect(verifySessionToken("", secret, now)).toBeNull();
  expect(verifySessionToken("abc", secret, now)).toBeNull();
  expect(verifySessionToken(`${token}.extra`, secret, now)).toBeNull();
  expect(verifySessionToken(forge("not an object"), secret, now)).toBeNull();
  const junk = Buffer.from("{not json").toString("base64url");
  const signed = `${junk}.${createHmac("sha256", secret).update(junk).digest("base64url")}`;
  expect(verifySessionToken(signed, secret, now)).toBeNull();
});
