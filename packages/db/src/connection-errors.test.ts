import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { isDatabaseUnreachable } from "./connection-errors.ts";

const withCode = (code: string) => Object.assign(new Error(code), { code });

describe("isDatabaseUnreachable", () => {
  it.each(["CONNECTION_CLOSED", "ECONNRESET", "QUERY_TIMEOUT", "25P03", "57P01", "08006"])(
    "knows %s",
    (code) => {
      expect(isDatabaseUnreachable(withCode(code))).toBe(true);
      expect(isDatabaseUnreachable(new Error("Failed query", { cause: withCode(code) }))).toBe(
        true,
      );
    },
  );

  it.each(["23503", "22P02", "40P01"])("leaves %s to the query", (code) => {
    expect(isDatabaseUnreachable(new Error("Failed query", { cause: withCode(code) }))).toBe(false);
  });

  it("knows a refused connection as the driver reports it", async () => {
    const client = postgres("postgres://nobody@127.0.0.1:1/none", { max: 1 });
    const error = await client`select 1`.catch((failure: unknown) => failure);
    await client.end();
    expect(isDatabaseUnreachable(error)).toBe(true);
  });
});
