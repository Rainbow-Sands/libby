import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

type DB = PostgresJsDatabase<typeof schema>;
export type DatabaseTransaction = Parameters<Parameters<DB["transaction"]>[0]>[0];

// Every client's. `infer` types a Date, boolean or array parameter from its
// JavaScript value, as postgres.js 3 did and the queries here were written for.
// While Postgres refuses connections, every query is rejected at once until the
// next attempt: `backoff` makes that a second at most, not 20, so queries work
// again soon after it is back.
//
// A connection is replaced after a minute, once it isn't in use: after a
// failover it may lead to a server that stays read only, where nothing could be
// saved while new connections work.
export const CONNECTION_LIFE_SECONDS = 60;
const OPTIONS = {
  infer: true,
  backoff: (n: number) => Math.min(3 ** n / 100, 1),
  max_lifetime: CONNECTION_LIFE_SECONDS,
};

let instance: DB | null = null;
let client: postgres.Sql | null = null;
let limits: Required<QueryLimits> | null = null;
let idleTransactionLimit: number | null = null;

export interface QueryLimits {
  // How long a query may take, waiting for a connection and for locks included,
  // before it is canceled. It fails once the server answers that, or 5 seconds
  // later. (One sent behind another on the same connection gets the time anew
  // when its turn comes.) In a transaction each statement gets this long, and
  // the wait for the transaction's connection comes on top.
  querySeconds?: number;
  connectSeconds?: number;
  // A connection unused this long is closed.
  idleSeconds?: number;
  // Postgres ends a transaction whose client says nothing for this long between
  // two statements. Longer than a transaction ever waits for something else:
  // its first job of a queue may take a connection and a query of pg-boss's.
  idleTransactionSeconds?: number;
}

// Makes every query of this process's client fail once it took too long, for
// the bot and the worker: a network that goes silent closes no connection, so a
// query would wait many minutes for its answer, and hold up the clip or the
// session it is for. When the server doesn't answer the cancel either, the
// connection is closed. The connections nobody was using are just as dead, and
// each would cost another query its whole limit, so they are closed when idle.
// A query that failed this way may have committed, as when a connection drops.
//
// Postgres may not notice for hours that a connection is dead, and keeps the
// locks of its unfinished transaction. A /start cut off like that would refuse
// every other in its server, so Postgres ends such a transaction itself.
//
// The job queue's own connections get the same limits (startJobQueue).
//
// Call it before the first query. Without it no query is limited: migrations
// and the web app's may take their time.
export function limitQueries({
  querySeconds = 30,
  connectSeconds = 10,
  idleSeconds = 30,
  idleTransactionSeconds = 60,
}: QueryLimits = {}): void {
  if (client) throw new Error("limitQueries must be called before the first query");
  limits = { querySeconds, connectSeconds, idleSeconds, idleTransactionSeconds };
  idleTransactionLimit = idleTransactionSeconds;
}

// Only has Postgres end a transaction it hears nothing more of, for the web
// app, whose dead connections would otherwise hold their locks as long. No
// transaction may therefore wait for a request's body, the storage or a model.
// Call it before the first query. Calling it again is fine: the dev server
// loads the module that does so each time it changes.
export function limitIdleTransactions(seconds = 60): void {
  if (idleTransactionLimit === seconds) return;
  if (client) throw new Error("limitIdleTransactions must be called before the first query");
  idleTransactionLimit = seconds;
}

// What limitQueries set, null without limits.
export function getQueryLimits(): Required<QueryLimits> | null {
  return limits;
}

// What every connection to Postgres is opened with.
export function connectionSettings(): { idle_in_transaction_session_timeout?: number } {
  if (idleTransactionLimit === null) return {};
  return { idle_in_transaction_session_timeout: idleTransactionLimit * 1000 };
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing required environment variable: DATABASE_URL");
  return url;
}

function getDb(): DB {
  if (!instance) {
    client = postgres(databaseUrl(), {
      ...OPTIONS,
      ...(limits && {
        query_timeout: limits.querySeconds,
        connect_timeout: limits.connectSeconds,
        idle_timeout: limits.idleSeconds,
      }),
      connection: connectionSettings(),
    });
    instance = drizzle(client, { schema });
  }
  return instance;
}

export interface TimeLimitedDbOptions {
  timeoutMs: number;
  connections: number;
}

// Runs work on a few connections of its own, and closes them when some work
// takes too long, so queries on a connection that hangs can be tried again
// without piling up. This is a shorter limit than limitQueries sets, and one
// for the whole of the work rather than each query. Work sharing the
// closed connections fails too, so all of it must be safe to repeat: it may
// have committed.
export class TimeLimitedDb {
  private open: { client: postgres.Sql; db: DB } | null = null;
  private readonly options: TimeLimitedDbOptions;

  constructor(options: TimeLimitedDbOptions) {
    this.options = options;
    timeLimited.add(this);
  }

  async run<T>(work: (db: DB) => Promise<T>): Promise<T> {
    const { timeoutMs, connections } = this.options;
    if (!this.open) {
      const newClient = postgres(databaseUrl(), {
        ...OPTIONS,
        max: connections,
        connect_timeout: Math.ceil(timeoutMs / 1000),
        idle_timeout: 60,
        connection: connectionSettings(),
      });
      this.open = { client: newClient, db: drizzle(newClient, { schema }) };
    }
    const used = this.open;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (this.open === used) this.open = null;
        void used.client.end({ timeout: 0 }).catch(() => undefined);
        const error = new Error(`the database did not answer within ${timeoutMs}ms`);
        // So that isDatabaseUnreachable knows it for an outage.
        reject(Object.assign(error, { code: "ETIMEDOUT" }));
      }, timeoutMs);
    });
    try {
      return await Promise.race([work(used.db), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    const { open } = this;
    this.open = null;
    await open?.client.end();
  }
}

const timeLimited = new Set<TimeLimitedDb>();

// Whether Postgres refused the values it was given (SQLSTATE classes 22 and
// 23), as opposed to being unreachable or busy: trying again won't help.
export function isDataError(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof postgres.PostgresError) return /^2[23]/.test(cause.code);
  }
  return false;
}

// Closes the clients' connections, for tests that drop their database. The
// next query opens a new client, without limits.
export async function closeDb(): Promise<void> {
  const open = client;
  instance = null;
  client = null;
  limits = null;
  idleTransactionLimit = null;
  await Promise.all([open?.end(), ...[...timeLimited].map((limited) => limited.close())]);
}

// Lazy proxy: importing this module never reads DATABASE_URL or opens a
// connection. The real client is created on first query, so build-time module
// analysis (e.g. SvelteKit's prerender pass) doesn't require the env var.
export const db = new Proxy({} as DB, {
  get(_target, prop) {
    const real = getDb();
    const value = (real as unknown as Record<string | symbol, unknown>)[prop];
    return typeof value === "function" ? value.bind(real) : value;
  },
});
