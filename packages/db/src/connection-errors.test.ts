import { createServer, type AddressInfo, type Socket } from "node:net";
import { PgBoss } from "pg-boss";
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
