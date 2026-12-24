import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";
import { expect, it } from "vitest";
import { describeDatabaseError, storedErrorMessage } from "./stored-error.ts";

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
