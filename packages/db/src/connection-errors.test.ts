import { createServer, type AddressInfo, type Socket } from "node:net";
import { PgBoss } from "pg-boss";
import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
  isDatabaseRefusing,
  isDatabaseTrouble,
  isDatabaseUnreachable,
  isFromDatabase,
} from "./connection-errors.ts";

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

  it.each([
    ["never answers", () => {}],
    ["hangs up", (socket: Socket) => socket.destroy()],
  ])("knows a database that %s as pg-boss reports it", async (_case, answer) => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      answer(socket);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const boss = new PgBoss({
      connectionString: `postgres://nobody@127.0.0.1:${port}/none`,
      connectionTimeoutMillis: 100,
      migrate: false,
    });
    boss.on("error", () => {});
    const error = await boss.start().catch((failure: unknown) => failure);
    for (const socket of sockets) socket.destroy();
    server.close();
    expect(error).toMatchObject({ message: expect.stringContaining("Connection terminated") });
    expect(isDatabaseUnreachable(error)).toBe(true);
  });
});

describe("isDatabaseTrouble", () => {
  it.each([
    "40001",
    "40P01",
    "42P01",
    "42501",
    "53100",
    "55P03",
    "57014",
    "58030",
    "XX001",
    "ECONNREFUSED",
  ])("knows %s", (code) => {
    expect(isDatabaseTrouble(withCode(code))).toBe(true);
    expect(isDatabaseTrouble(new Error("Failed query", { cause: withCode(code) }))).toBe(true);
  });

  // The second kind has five letters too, but is the bot's own disk.
  it.each(["23503", "22P02", "P0001", "EPERM", "ENOENT"])("leaves %s to what it is", (code) => {
    expect(isDatabaseTrouble(new Error("Failed query", { cause: withCode(code) }))).toBe(false);
    expect(isDatabaseTrouble(new Error("no code"))).toBe(false);
  });
});

describe("isDatabaseRefusing", () => {
  it.each(["25006", "28000", "28P01", "3D000", "53300", "57P03", "57P04"])("knows %s", (code) => {
    for (const error of [
      withCode(code),
      new Error("Failed query", { cause: withCode(code) }),
      new AggregateError([withCode(code)]),
    ]) {
      expect(isDatabaseRefusing(error)).toBe(true);
      expect(isDatabaseUnreachable(error)).toBe(true);
      expect(isFromDatabase(error)).toBe(true);
    }
  });

  it.each(["CONNECTION_CLOSED", "57P01", "42501", "EPIPE"])(
    "leaves %s, which the work may have brought about itself",
    (code) => expect(isDatabaseRefusing(withCode(code))).toBe(false),
  );
});

const refused = (port: number) =>
  Object.assign(new Error(`connect ECONNREFUSED 10.0.0.5:${port}`), { code: "ECONNREFUSED", port });

describe("isFromDatabase", () => {
  it("knows a refused connection by where it went", () => {
    vi.stubEnv("DATABASE_URL", "postgresql://libby@10.0.0.5:6000/libby");
    expect(isFromDatabase(refused(6000))).toBe(true);
    expect(isFromDatabase(new AggregateError([refused(6000)]))).toBe(true);
    expect(isFromDatabase(new TypeError("fetch failed", { cause: refused(443) }))).toBe(false);
    vi.stubEnv("DATABASE_URL", "postgresql://libby@10.0.0.5/libby");
    expect(isFromDatabase(refused(5432))).toBe(true);
    vi.unstubAllEnvs();
  });

  it("knows what the queue's own client says", () => {
    expect(isFromDatabase(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isFromDatabase(new Error("the model answered 500"))).toBe(false);
  });
});
