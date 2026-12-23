import net from "node:net";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { TimeLimitedDb } from "./client.ts";
import { isDatabaseUnreachable } from "./connection-errors.ts";

// Stands between the client and Postgres, and can stop passing anything on
// without closing a connection, as a dead network does.
async function flakyProxy() {
  const target = new URL(process.env.DATABASE_URL!);
  const state = { hanging: false };
  const sockets = new Set<net.Socket>();
  let opened = 0;
  const server = net.createServer((client) => {
    opened++;
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on("data", (data) => void (state.hanging || to.write(data)));
      from.on("error", () => undefined);
      from.on("close", () => {
        sockets.delete(from);
        to.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as net.AddressInfo).port);
  return {
    url: url.href,
    state,
    opened: () => opened,
    open: () => sockets.size / 2,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

const databaseUrl = process.env.DATABASE_URL;
afterEach(() => {
  process.env.DATABASE_URL = databaseUrl;
});

describe("TimeLimitedDb", () => {
  it("gives up on connections that hang and closes them, then works on new ones", async () => {
    const proxy = await flakyProxy();
    process.env.DATABASE_URL = proxy.url;
    const limited = new TimeLimitedDb({ timeoutMs: 500, connections: 2 });
    const ask = () => limited.run((db) => db.execute<{ one: number }>(sql`select 1 as one`));
    try {
      expect([...(await ask())]).toEqual([{ one: 1 }]);

      proxy.state.hanging = true;
      for (let round = 0; round < 3; round++) {
        const answers = await Promise.allSettled(Array.from({ length: 12 }, ask));
        expect(answers.every(({ status }) => status === "rejected")).toBe(true);
        for (const answer of answers) {
          if (answer.status === "rejected") {
            expect(isDatabaseUnreachable(answer.reason)).toBe(true);
          }
        }
      }
      expect(proxy.opened()).toBeLessThanOrEqual(8);

      proxy.state.hanging = false;
      expect([...(await ask())]).toEqual([{ one: 1 }]);
      await expect.poll(proxy.open).toBeLessThanOrEqual(2);

      // Also in the middle of a transaction.
      const transaction = limited.run((db) =>
        db.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          proxy.state.hanging = true;
          await tx.execute(sql`select 2`);
        }),
      );
      await expect(transaction).rejects.toThrow("did not answer within 500ms");
      proxy.state.hanging = false;
      expect([...(await ask())]).toEqual([{ one: 1 }]);
    } finally {
      await limited.close();
      proxy.close();
    }
  });
});
