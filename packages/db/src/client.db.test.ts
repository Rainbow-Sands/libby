import { randomUUID } from "node:crypto";
import net from "node:net";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeDb,
  db,
  limitIdleTransactions,
  limitQueries,
  TimeLimitedDb,
  type DatabaseTransaction,
} from "./client.ts";
import { isDatabaseUnreachable, isQueryCanceled } from "./connection-errors.ts";
import { enqueueJob, JOB_QUEUES, startJobQueue, stopJobQueue } from "./jobs.ts";
import { createRecordingSession, getRecoverableSessionsForGuild } from "./recording.ts";
import { sessions } from "./schema.ts";
import { createCampaign } from "./testing/fixtures.ts";

// Stands between the client and Postgres, and can stop passing anything on
// without closing a connection, as a dead network does.
async function flakyProxy() {
  const target = new URL(process.env.DATABASE_URL!);
  // unnoticed: Postgres isn't told either when a client gives up.
  const state = { hanging: false, unnoticed: false };
  const sockets = new Set<net.Socket>();
  let opened = 0;
  // The first message of each connection, which holds its settings.
  const greetings: string[] = [];
  const server = net.createServer((client) => {
    opened++;
    client.once("data", (data) => greetings.push(data.toString("latin1")));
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
        // destroySoon() sends what was already received, such as a request to
        // cancel a query, and then closes.
        if (!state.unnoticed) {
          if (state.hanging) to.destroy();
          else to.destroySoon();
        }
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
    greetings,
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
    const ask = () => limited.run((own) => own.execute<{ one: number }>(sql`select 1 as one`));
    // A loaded machine may need more than the limit to connect.
    const works = () =>
      vi.waitFor(async () => expect([...(await ask())]).toEqual([{ one: 1 }]), 10_000);
    try {
      await works();
      const before = proxy.opened();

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
      expect(proxy.opened() - before).toBeLessThanOrEqual(7);

      proxy.state.hanging = false;
      await works();
      await expect.poll(proxy.open).toBeLessThanOrEqual(2);

      // Also in the middle of a transaction.
      const transaction = limited.run((own) =>
        own.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          proxy.state.hanging = true;
          await tx.execute(sql`select 2`);
        }),
      );
      await expect(transaction).rejects.toThrow("did not answer within 500ms");
      proxy.state.hanging = false;
      await works();
    } finally {
      await limited.close();
      proxy.close();
    }
  });
});

const one = () => db.execute<{ one: number }>(sql`select 1 as one`);

const unreachable = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(Error);
  expect(isDatabaseUnreachable(error)).toBe(true);
};

const send = () =>
  db.transaction(async (tx) => {
    await tx.execute(sql`select 1`);
    await enqueueJob(tx, JOB_QUEUES.advanceProcessingRun, { runId: "run-1" }, randomUUID());
  });

// Ends once another connection waits for the advisory lock 42.
const someoneWaits = (tx: DatabaseTransaction) =>
  vi.waitFor(async () => {
    const [row] = await tx.execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_locks
        where locktype = 'advisory' and objid = 42 and not granted
          and database = (select oid from pg_database where datname = current_database())`,
    );
    expect(row!.waiting).toBe(1);
  }, 15_000);

describe("limitQueries", () => {
  // The bot's limits, scaled down.
  async function limited(act: (proxy: Awaited<ReturnType<typeof flakyProxy>>) => Promise<void>) {
    await closeDb();
    const proxy = await flakyProxy();
    process.env.DATABASE_URL = proxy.url;
    limitQueries({ querySeconds: 1, connectSeconds: 1, idleSeconds: 1 });
    try {
      await act(proxy);
    } finally {
      proxy.close();
      await closeDb();
    }
  }

  it("fails queries on connections gone silent as an outage, and works again after one limit", async () => {
    await limited(async (proxy) => {
      // Fills the pool, so many connections die at once.
      await Promise.all(Array.from({ length: 10 }, () => db.execute(sql`select pg_sleep(0.2)`)));
      expect(proxy.opened()).toBe(10);
      proxy.state.hanging = true;

      const transaction = db.transaction((tx) => tx.execute(sql`select 1`));
      // More than there are connections, so some never get one.
      const queries = Array.from({ length: 14 }, () =>
        db.transaction((tx) => tx.execute(sql`select 1`)),
      );
      for (const answer of await Promise.allSettled([one(), transaction, ...queries])) {
        expect(answer.status === "rejected" && isDatabaseUnreachable(answer.reason)).toBe(true);
      }

      proxy.state.hanging = false;
      const back = Date.now();
      // One connection limit, for connections begun in the silence, and some time
      // for a loaded machine.
      await vi.waitFor(async () => expect([...(await one())]).toEqual([{ one: 1 }]), 10_000);
      expect(Date.now() - back).toBeLessThan(4_000);
    });
  }, 15_000);

  it("rolls back a transaction that waits too long for a lock, and leaves shorter waits alone", async () => {
    await limited(async () => {
      const lock = sql`select pg_advisory_xact_lock(42)`;
      // Until told, never for a time: a slow machine may need all of that time
      // before the other side even asks for the lock.
      const holdLock = async (until: (tx: DatabaseTransaction) => Promise<unknown>) => {
        let locked!: () => void;
        const held = new Promise<void>((resolve) => (locked = resolve));
        const done = other.run((otherDb) =>
          otherDb.transaction(async (tx) => {
            await tx.execute(lock);
            locked();
            await until(tx);
          }),
        );
        await Promise.race([held, done]);
        return { done };
      };
      const other = new TimeLimitedDb({ timeoutMs: 20_000, connections: 1 });
      const wait = () =>
        db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(43)`);
          await tx.execute(lock);
        });
      try {
        const short = await holdLock(someoneWaits);
        await wait();
        await short.done;

        let failed!: () => void;
        const failure = new Promise<void>((resolve) => (failed = resolve));
        const long = await holdLock(() => failure);
        const error = await wait()
          .catch((reason: unknown) => reason)
          .finally(failed);
        expect(error).toMatchObject({ cause: { code: "QUERY_TIMEOUT" } });
        // Postgres answered, so this is no outage.
        expect(isDatabaseUnreachable(error)).toBe(false);
        expect(isQueryCanceled(error)).toBe(true);
        // It let go of the lock it had.
        const [free] = await db.execute<{ free: boolean }>(
          sql`select pg_try_advisory_xact_lock(43) as free`,
        );
        expect(free!.free).toBe(true);
        await long.done;
      } finally {
        await other.close();
      }
    });
  }, 30_000);

  it("covers the job queue's own connections, also in the middle of a transaction", async () => {
    await stopJobQueue();
    await closeDb();
    const proxy = await flakyProxy();
    try {
      limitQueries({ querySeconds: 1, connectSeconds: 1, idleSeconds: 30 });
      process.env.DATABASE_URL = proxy.url;
      await startJobQueue();
      // Only the queue's connections go silent.
      process.env.DATABASE_URL = databaseUrl;
      proxy.state.hanging = true;
      await unreachable(send());
      // On a new connection too, which isn't answered either.
      await unreachable(send());
      proxy.state.hanging = false;
      await vi.waitFor(send, 5_000);

      // Starting it, as the bot does first of all.
      await stopJobQueue();
      proxy.state.hanging = true;
      process.env.DATABASE_URL = proxy.url;
      await unreachable(startJobQueue());
    } finally {
      proxy.close();
      await stopJobQueue();
      await closeDb();
    }
  }, 20_000);

  it("frees what a dead connection held, though Postgres never noticed", async () => {
    const campaignId = await createCampaign();
    const open = (id: string) =>
      createRecordingSession({
        id,
        campaignId,
        guildId: "g1",
        channelId: "c1",
        sessionDir: `/${id}`,
      });
    await closeDb();
    const proxy = await flakyProxy();
    process.env.DATABASE_URL = proxy.url;
    limitQueries({
      querySeconds: 1,
      connectSeconds: 1,
      idleSeconds: 30,
      idleTransactionSeconds: 2,
    });
    const others = new TimeLimitedDb({ timeoutMs: 1_000, connections: 1 });
    try {
      proxy.state.unnoticed = true;
      // A /start cut off before its commit, and a heartbeat's connection.
      const cutOff = (own: typeof db) =>
        own.transaction(async (tx) => {
          await tx.insert(sessions).values({
            id: own === db ? "dead-start" : "dead-other",
            campaignId,
            guildId: own === db ? "g1" : "g2",
            channelId: "c1",
            sessionDir: "/dead",
            startedAt: new Date(),
          });
          proxy.state.hanging = true;
          await tx.execute(sql`select 1`);
        });
      await unreachable(cutOff(db));
      proxy.state.hanging = false;
      await unreachable(others.run(cutOff as never));
      proxy.state.hanging = false;

      // Both held a place in sessions_recording_guild_unique.
      await vi.waitFor(async () => {
        const [held] = await db.execute<{ count: number }>(
          sql`select count(*)::int from pg_stat_activity
            where datname = current_database() and state like 'idle in transaction%'`,
        );
        expect(held!.count).toBe(0);
      }, 10_000);
      await open("alive");
      expect(await getRecoverableSessionsForGuild("g1")).toMatchObject([{ id: "alive" }]);
    } finally {
      await others.close();
      proxy.close();
      await closeDb();
    }
  }, 20_000);

  it("closes connections nobody uses, the job queue's too", async () => {
    await stopJobQueue();
    await limited(async (proxy) => {
      await startJobQueue();
      try {
        await Promise.all(Array.from({ length: 5 }, () => db.execute(sql`select pg_sleep(0.2)`)));
        await send();
        expect(proxy.open()).toBeGreaterThan(0);
        await expect.poll(proxy.open, { timeout: 5_000 }).toBe(0);
      } finally {
        await stopJobQueue();
      }
    });
  }, 15_000);

  it.each([
    ["limitQueries", limitQueries],
    ["limitIdleTransactions", limitIdleTransactions],
  ])(
    "has Postgres end a silent transaction after a minute, on every connection (%s)",
    async (_name, limit) => {
      await stopJobQueue();
      await closeDb();
      const proxy = await flakyProxy();
      process.env.DATABASE_URL = proxy.url;
      const others = new TimeLimitedDb({ timeoutMs: 5_000, connections: 1 });
      const setting = "idle_in_transaction_session_timeout\u000060000\u0000";
      // The connections opened by this work all ask for it.
      const asks = async (work: () => Promise<unknown>) => {
        const before = proxy.greetings.length;
        await work();
        const opened = proxy.greetings.slice(before);
        expect(opened.length).toBeGreaterThan(0);
        for (const greeting of opened) expect(greeting).toContain(setting);
      };
      try {
        limit();
        await asks(startJobQueue);
        await asks(one);
        await asks(() => others.run((own) => own.execute(sql`select 1`)));
      } finally {
        await others.close();
        await stopJobQueue();
        await closeDb();
        proxy.close();
      }
    },
    15_000,
  );

  it("refuses to be called once queries run, when it would limit nothing", async () => {
    await one();
    expect(() => limitQueries()).toThrow("before the first query");
    expect(() => limitIdleTransactions()).toThrow("before the first query");
  });
});

describe("limitIdleTransactions", () => {
  it("ends a transaction that says nothing, and leaves a slow query alone", async () => {
    await closeDb();
    limitIdleTransactions(1);
    try {
      const slow = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_sleep(2.5)`);
        return "done";
      });
      const silent = db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        await tx.execute(sql`select 1`);
      });
      await Promise.all([expect(slow).resolves.toBe("done"), unreachable(silent)]);
      // The dev server calls it each time the module that does is loaded.
      limitIdleTransactions(1);
    } finally {
      await closeDb();
    }
  }, 15_000);
});
