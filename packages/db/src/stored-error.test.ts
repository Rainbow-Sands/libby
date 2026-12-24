import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";
import { expect, it } from "vitest";
import {
  describeDatabaseError,
  describeKeptError,
  errorForLog,
  errorFromFields,
  queueOf,
  storedErrorMessage,
  withoutParams,
} from "./stored-error.ts";

it("says why the database couldn't be reached, without the connection string", async () => {
  const client = postgres("postgres://libby:hunter2@127.0.0.1:1/none", { max: 1 });
  const cause = await client`select 1`.then(
    () => undefined,
    (error: unknown) => error as Error,
  );
  await client.end();
  const stored = storedErrorMessage(new DrizzleQueryError("select $1", ["a"], cause));
  expect(stored).toMatch(/^Database error: .*ECONNREFUSED.*\nFailed query: select \$1$/);
  expect(stored).not.toContain("hunter2");
  const echoed = Object.assign(new Error("bad postgres://libby:hunter2@db/x"), { code: "42601" });
  expect(storedErrorMessage(new DrizzleQueryError("select 1", [], echoed))).toBe(
    "Database error: bad … (42601)\nFailed query: select 1",
  );
});

it("doesn't repeat a parameter that couldn't be sent", () => {
  const cause = Object.assign(new TypeError("must be a string. Received 'secret'"), {
    code: "ERR_INVALID_ARG_TYPE",
  });
  expect(storedErrorMessage(new DrizzleQueryError("select $1", ["secret"], cause))).toBe(
    "Database error: must be a string. (ERR_INVALID_ARG_TYPE)\nFailed query: select $1",
  );
});

it("knows an answer of Postgres to pg-boss's queries", () => {
  const denied = Object.assign(new Error("permission denied for table job"), {
    code: "42501",
    severity: "ERROR",
    detail: "a secret",
  });
  expect(storedErrorMessage(denied)).toBe(
    "Database error: permission denied for table job (42501)",
  );
});

it("leaves every other error as it is", () => {
  expect(describeDatabaseError(new Error("the model is gone"))).toBeNull();
  expect(storedErrorMessage(new Error("the model is gone"))).toBe("the model is gone");
  expect(storedErrorMessage("a string")).toBe("a string");
});

it("logs an error with its causes, and none of what their other fields hold", () => {
  const cause = Object.assign(new Error("429"), { requestBodyValues: "a secret" });
  const logged = errorForLog(new Error("no recap", { cause }));
  expect(logged).toMatch(/^Error: no recap\n +at .*\nCaused by: Error: 429\n +at /s);
  expect(logged).not.toContain("a secret");
  expect(errorForLog("a string")).toBe("a string");
});

it("logs no parameter, whatever is in it", () => {
  const secret = "one\n    at two\nparams: three";
  const cause = Object.assign(new Error("disk full"), { code: "53100", severity: "ERROR" });
  const logged = errorForLog(new DrizzleQueryError("select $1", [secret], cause));
  expect(logged).toMatch(
    /^Database error: disk full \(53100\)\nFailed query: select \$1\nError\n +at .*\nError\n +at /s,
  );
  expect(logged).not.toMatch(/two|three/);
});

it("finds nothing to say in what a job kept when there is nothing", () => {
  for (const kept of [null, undefined, "text", {}, { value: 1 }]) {
    expect(describeKeptError(kept)).toBeNull();
  }
  expect(describeKeptError({ message: "ffmpeg failed" })).toBe("ffmpeg failed");
  // Of pg-boss's own driver.
  expect(describeKeptError({ message: "no table", code: "42P01", severity: "ERROR" })).toBe(
    "Database error: no table (42P01)",
  );
});

it("takes the parameters out of an error stored earlier, also a cut one", () => {
  expect(withoutParams("Failed query: select $1\nparams: a secret\nparams: b")).toBe(
    "Failed query: select $1",
  );
  const stack = "Error: Failed query: select $1\nparams: a secret\n    at one (file.ts:1:1)";
  expect(withoutParams(`Processing exhausted its retry limit: ${stack}`)).toBe(
    "Processing exhausted its retry limit: Error: Failed query: select $1",
  );
  expect(withoutParams(null)).toBeNull();
  expect(withoutParams("The model said\nparams: 7")).toBe("The model said\nparams: 7");
});

it("logs what a wrapper adds, a code, and each of several errors", () => {
  const cause = Object.assign(new Error("disk full"), { code: "53100", severity: "ERROR" });
  const query = new DrizzleQueryError("select $1", ["a secret"], cause);
  const logged = errorForLog(new Error("could not close it", { cause: query }));
  expect(logged).toContain("\nError: could not close it\n    at ");
  // One that repeats the query's own message has the parameters.
  expect(errorForLog(new Error(`again: ${query.message}`, { cause: query }))).not.toContain(
    "a secret",
  );
  expect(errorForLog(new Error(`again: ${query.message}`))).not.toContain("a secret");
  expect(errorForLog(Object.assign(new Error("refused"), { status: 403 }))).toMatch(
    /^Error: refused \{ status: 403 \}\n +at /,
  );
  const both = errorForLog(new AggregateError([new Error("one"), query], "neither worked"));
  expect(both).toContain("of: Error: one");
  expect(both).toContain("Database error: disk full (53100)");
  expect(both).not.toContain("a secret");
});

it("logs which request to Discord or to the storage failed, without a token", () => {
  const discord = Object.assign(new Error("Missing Access"), {
    code: 50001,
    status: 403,
    method: "POST",
    url: "https://discord.com/api/v10/channels/123456789012345678/messages?limit=1",
    requestBody: { json: { content: "a secret" } },
  });
  expect(errorForLog(discord)).toMatch(
    /^Error: Missing Access \{ code: 50001, status: 403, method: POST, path: \/api\/v10\/channels\/123456789012345678\/messages \}\n/,
  );
  const token = "aW50ZXJhY3Rpb246MTIzNDU2Nzg5MDEyMzQ1Njc4";
  const url = `https://discord.com/api/v10/webhooks/123456789012345678/${token}/messages/@original`;
  expect(errorForLog(Object.assign(new Error("Unknown"), { url }))).toContain(
    "{ path: /api/v10/webhooks/123456789012345678/…/messages/@original }",
  );
  for (const other of [
    "https://ai.example/v1/secret/chat?key=hidden",
    "https://discord.com.example/api/v10/secret",
    "https://ai.example/https://discord.com/api/secret",
  ]) {
    const logged = errorForLog(Object.assign(new Error("no"), { url: other }));
    expect(logged).toMatch(/^Error: no\n/);
    expect(logged).not.toMatch(/secret|hidden|example/);
  }
  const storage = Object.assign(new Error("Access Denied"), { $metadata: { httpStatusCode: 403 } });
  expect(errorForLog(storage)).toMatch(/^Error: Access Denied \{ http: 403 \}\n/);
});

it("makes an error of what pg-boss hands over, without its other fields", () => {
  const real = new Error("real");
  expect(errorFromFields(real)).toBe(real);
  const given = {
    message: "unsupported Unicode escape sequence",
    stack: "error: unsupported Unicode escape sequence\n    at one (file.ts:1:1)",
    code: "22P05",
    severity: "ERROR",
    detail: "a secret",
    where: "JSON data, line 1: a secret",
    queue: "transcribe",
  };
  const logged = errorForLog(errorFromFields(given));
  expect(logged).toContain("Database error: unsupported Unicode escape sequence (22P05)");
  expect(logged).toContain("at one (file.ts:1:1)");
  expect(logged).not.toContain("a secret");
  expect(errorForLog(errorFromFields(undefined))).toContain("pg-boss gave no reason");
});

it("ends soon for errors that hold each other many times", () => {
  let inner = new Error("the innermost");
  for (let i = 0; i < 24; i++) inner = new AggregateError([inner, inner], `level ${i}`);
  const all = Array.from({ length: 10 }, (_, i) => new AggregateError([], `one ${i}`));
  for (const one of all) one.errors.push(...all);
  const began = performance.now();
  const logged = errorForLog(inner);
  errorForLog(all[0]);
  expect(performance.now() - began).toBeLessThan(1_000);
  expect(logged).toContain("level 20");
  expect(logged).not.toContain("level 19");
});

// As pg-boss hands over an error of one of its workers.
const given = (said: string, queue: string) => ({
  message: `${said} (Queue: ${queue}, Worker: 0b0c-1f)`,
  code: "22P02",
  severity: "ERROR",
});

it("names pg-boss's queue, and nothing else that the message says", () => {
  const queues = ["transcribe-segment"];
  const real = given('invalid input syntax for type uuid: "a secret"', "transcribe-segment");
  expect(queueOf(real, queues)).toBe("transcribe-segment");
  expect(errorForLog(errorFromFields(real))).toMatch(
    /^Database error: invalid input syntax for type uuid \(22P02\)\n/,
  );
  expect(queueOf(given("no", "a-secret"), queues)).toBeNull();
  expect(queueOf(undefined, queues)).toBeNull();
});

it("takes it only from the end of the message", () => {
  const message = `${given("said", "transcribe-segment").message} in what people wrote`;
  expect(queueOf({ message }, ["transcribe-segment"])).toBeNull();
  expect(errorFromFields({ message }).message).toBe(message);
});

it.each([
  ["", {}],
  [" of a query", { query: "select $1", params: ["a secret"] }],
])("keeps the frames of an error%s that names the queue", (_of, fields) => {
  const { message, ...rest } = given("no $& such\ntable", "transcribe-segment");
  const stack = `error: ${message}\n    at one (file.ts:1:1)\n    at two (file.ts:2:2)`;
  const logged = errorForLog(errorFromFields({ ...rest, ...fields, message, stack }));
  expect(logged).toContain("\n    at one (file.ts:1:1)\n    at two (file.ts:2:2)");
  expect(logged).not.toMatch(/Worker|a secret/);
});

it("makes an error of anything that pg-boss could hand over", () => {
  const itself: Record<string, unknown> = { message: "its own cause" };
  itself.cause = itself;
  const failing = Object.defineProperty({}, "message", {
    get() {
      throw new Error("a secret");
    },
  });
  for (const odd of [itself, failing]) {
    expect(errorFromFields(odd).message).toBe("an error that Libby can't print");
    expect(queueOf(odd, ["transcribe-segment"])).toBeNull();
  }
});
