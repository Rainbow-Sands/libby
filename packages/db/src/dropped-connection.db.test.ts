import net from "node:net";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { closeDb, db, TimeLimitedDb } from "./client.ts";

// Stands between the client and Postgres, to drop the client's connections as
// a restarting database or a network does.
async function droppingProxy() {
  const target = new URL(process.env.DATABASE_URL!);
  const clients = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    clients.add(client);
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("error", () => undefined);
    upstream.on("error", () => undefined);
    client.on("close", () => {
      clients.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as net.AddressInfo).port);
  const drop = () => {
    for (const client of clients) client.destroy();
  };
  return {
    url: url.href,
    drop,
    close: () => (drop(), server.close()),
    reopen: () =>
      new Promise<void>((resolve) => server.listen(Number(url.port), "127.0.0.1", resolve)),
  };
}

const databaseUrl = process.env.DATABASE_URL;
afterEach(async () => {
  await closeDb();
  process.env.DATABASE_URL = databaseUrl;
});

// postgres.js 3 threw from a timer here, which nothing can catch: it ended the
// bot in the middle of a recording. The connection then never sent anything
// again. (Vitest fails the run on an uncaught exception.)
describe("a connection dropped in the middle of a transaction", () => {
  it.each(["between two queries", "during a query"])(
    "%s only fails the transaction, and later queries work",
    async (when) => {
      await closeDb();
      const proxy = await droppingProxy();
      process.env.DATABASE_URL = proxy.url;
      try {
        for (let round = 0; round < 3; round++) {
          const transaction = db.transaction(async (tx) => {
            await tx.execute(sql`select 1`);
            if (when === "during a query") {
              setTimeout(proxy.drop, 50);
              await tx.execute(sql`select pg_sleep(5)`);
            } else {
              proxy.drop();
              await new Promise((resolve) => setTimeout(resolve, 50));
              await tx.execute(sql`select 2`);
            }
          });
          await expect(transaction).rejects.toThrow();
          expect([...(await db.execute(sql`select 1 as one`))]).toEqual([{ one: 1 }]);
        }
      } finally {
        await closeDb();
        proxy.close();
      }
    },
    15_000,
  );
});

const works = (query: () => Promise<unknown>) =>
  query().then(
    () => true,
    () => false,
  );
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

// By default the client waits up to 20 seconds between attempts, and rejects
// every query meanwhile.
it("answers again within about a second once Postgres is back, in every pool", async () => {
  await closeDb();
  const proxy = await droppingProxy();
  process.env.DATABASE_URL = proxy.url;
  const limited = new TimeLimitedDb({ timeoutMs: 10_000, connections: 2 });
  const pools = [
    () => db.execute(sql`select 1`),
    () => limited.run((limitedDb) => limitedDb.execute(sql`select 1`)),
  ];
  try {
    for (const query of pools) expect(await works(query)).toBe(true);
    proxy.close();
    const until = Date.now() + 4_000;
    while (Date.now() < until) {
      for (const query of pools) expect(await works(query)).toBe(false);
      await pause();
    }

    await proxy.reopen();
    const back = Date.now();
    await Promise.all(
      pools.map(async (query) => {
        while (!(await works(query))) await pause();
        expect(Date.now() - back).toBeLessThan(1_300);
      }),
    );
  } finally {
    await limited.close();
    await closeDb();
    proxy.close();
  }
}, 30_000);
