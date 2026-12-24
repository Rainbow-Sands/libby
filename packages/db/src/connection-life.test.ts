import { afterEach, beforeEach, expect, it, vi } from "vitest";

// After a failover a connection may lead to a server that stays read only, so
// none may live longer than a minute.

const opened = vi.hoisted(() => ({ clients: [] as unknown[], queues: [] as unknown[] }));
vi.mock("postgres", () => ({
  default: (_url: string, options: unknown) => {
    opened.clients.push(options);
    throw new Error("opened");
  },
}));
vi.mock("pg-boss", () => ({
  PgBoss: class {
    constructor(options: unknown) {
      opened.queues.push(options);
    }
    on() {}
    start() {
      return Promise.reject(new Error("opened"));
    }
  },
  fromDrizzle: () => ({}),
}));

beforeEach(() => vi.stubEnv("DATABASE_URL", "postgresql://user:pass@example.com/database"));
afterEach(() => vi.unstubAllEnvs());

it("replaces every connection after a minute", async () => {
  const { db, TimeLimitedDb } = await import("./client.ts");
  const { startJobQueue } = await import("./jobs.ts");
  expect(() => db.select()).toThrow("opened");
  const own = new TimeLimitedDb({ timeoutMs: 1_000, connections: 1 });
  await expect(own.run(async () => undefined)).rejects.toThrow("opened");
  await expect(startJobQueue({ worker: true })).rejects.toThrow("opened");
  await expect(startJobQueue()).rejects.toThrow("opened");

  const life = { max_lifetime: 60 };
  expect(opened.clients).toEqual([expect.objectContaining(life), expect.objectContaining(life)]);
  const queueLife = { maxLifetimeSeconds: 60 };
  expect(opened.queues).toEqual([
    expect.objectContaining(queueLife),
    expect.objectContaining(queueLife),
  ]);
});
