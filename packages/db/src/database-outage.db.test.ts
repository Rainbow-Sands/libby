import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { isDatabaseRefusing, isFromDatabase } from "./connection-errors.ts";
import {
  LAPSED_PUT_BACKS,
  pingDatabase,
  putBackLapsedJob,
  renewJobClaims,
} from "./database-outage.ts";
import { JOB_QUEUES, releaseActiveJobs, startJobQueue, stopJobQueue } from "./jobs.ts";

// What pg-boss does to the jobs of a worker that couldn't reach the database,
// and how they get out of it, against a real Postgres and pg-boss's own
// supervisor (`pnpm test:db`).

const RUNS = JOB_QUEUES.advanceProcessingRun;
const WORLD = JOB_QUEUES.updateCampaignWorld;

interface JobRow extends Record<string, unknown> {
  id: string;
  name: string;
  state: string;
  retry_count: number;
  retry_limit: number;
}
const jobRow = async (id: string) =>
  (
    await db.execute<JobRow>(
      sql`select id, name, state, retry_count, retry_limit from pgboss.job where id = ${id}`,
    )
  )[0]!;
const rowsOf = (name: string) =>
  db.execute<JobRow>(
    sql`select id, name, state, retry_count, retry_limit from pgboss.job where name = ${name}`,
  );

// A job a worker took, on its first attempt or its last.
async function takenJob(name: string = RUNS, last = false, singletonKey?: string) {
  const boss = await startJobQueue();
  const id = randomUUID();
  await boss.send(name, { runId: randomUUID() }, { id, ...(singletonKey && { singletonKey }) });
  if (last) await db.execute(sql`update pgboss.job set retry_count = retry_limit where id = ${id}`);
  await take(name);
  return id;
}
async function take(name: string) {
  const boss = await startJobQueue();
  await db.execute(sql`update pgboss.job set start_after = now() where name = ${name}`);
  return boss.fetch(name);
}
const claim = async (id: string) => {
  const { name, retry_count } = await jobRow(id);
  return { name, id, retryCount: retry_count };
};
// An hour without a heartbeat, and the supervisor's look at it afterwards.
async function lapse(id: string) {
  await db.execute(sql`update pgboss.job set heartbeat_on = heartbeat_on - interval '1 hour',
    started_on = started_on - interval '1 hour' where id = ${id}`);
  await supervise((await jobRow(id)).name);
}
async function supervise(name: string) {
  const boss = await startJobQueue();
  // It looks at a queue once a minute.
  await db.execute(sql`update pgboss.queue set monitor_on = null, monitor_claim_on = null`);
  await boss.supervise(name);
}
const fail = async (id: string) => {
  const boss = await startJobQueue();
  await boss.fail((await jobRow(id)).name, id, new Error("the model answered 500"));
};

const setReadOnly = (on: boolean) =>
  db.execute(
    sql.raw(
      `do $$ begin execute format('alter database %I ${
        on ? "set default_transaction_read_only = on" : "reset default_transaction_read_only"
      }', current_database()); end $$`,
    ),
  );

describe("a database that refuses", () => {
  afterEach(() => setReadOnly(false));

  it("is told by the ping when it is read only, and when it no longer is", async () => {
    await expect(pingDatabase()).resolves.toBeUndefined();
    await setReadOnly(true);
    // The ping's connection from before may still take changes.
    await db.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()`);
    await expect.poll(() => pingDatabase().then(() => null, isDatabaseRefusing)).toBe(true);
    await setReadOnly(false);
    await expect(pingDatabase()).resolves.toBeUndefined();
  });

  it("never has the worker's queue keep a connection that stays read only", async () => {
    await setReadOnly(true);
    await expect(startJobQueue({ worker: true })).rejects.toSatisfy(isDatabaseRefusing);
    await setReadOnly(false);
    const boss = await startJobQueue({ worker: true });
    const send = () => boss.send(RUNS, { runId: randomUUID() });
    await expect(send()).resolves.toEqual(expect.any(String));

    // A failover: the connections are gone, and new ones are read only at first.
    await setReadOnly(true);
    await db.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()`);
    // Not even by what only reads, or the next save would fail on that connection.
    await expect.poll(() => boss.getQueues().then(() => null, isDatabaseRefusing)).toBe(true);
    await setReadOnly(false);
    await expect(send()).resolves.toEqual(expect.any(String));
    await stopJobQueue({ graceful: false });
  });

  it.each([
    ["the user", (url: URL) => void (url.username = "nobody")],
    ["the password", (url: URL) => void (url.password = "wrong")],
    ["a missing database", (url: URL) => void (url.pathname = "/libby_no_such_database")],
  ])("is known when it refuses %s, from either driver", async (what, change) => {
    const url = new URL(process.env.DATABASE_URL!);
    change(url);
    const client = postgres(url.href, { max: 1 });
    const boss = new PgBoss({ connectionString: url.href, migrate: false });
    boss.on("error", () => {});
    const errors = await Promise.all([
      client`select 1`.then(
        () => null,
        (error: unknown) => error,
      ),
      boss.start().then(
        () => null,
        (error: unknown) => error,
      ),
    ]);
    await client.end();
    for (const error of errors) {
      // A server that trusts everyone takes any password.
      if (what === "the password" && error === null) continue;
      expect(error).toSatisfy(isDatabaseRefusing);
      expect(error).toSatisfy(isFromDatabase);
    }
  });
});

describe("renewJobClaims", () => {
  it("keeps the supervisor from failing a job whose heartbeat stopped in the outage", async () => {
    const id = await takenJob();
    await db.execute(
      sql`update pgboss.job set heartbeat_on = heartbeat_on - interval '1 hour' where id = ${id}`,
    );
    await renewJobClaims([await claim(id)]);
    await supervise(RUNS);
    expect(await jobRow(id)).toMatchObject({ state: "active", retry_count: 0 });
  });

  it("takes back a job the supervisor had just failed, so it can go back uncounted", async () => {
    const id = await takenJob();
    const held = await claim(id);
    await lapse(id);
    expect((await jobRow(id)).state).toBe("retry");

    await renewJobClaims([held]);
    expect(await jobRow(id)).toMatchObject({ state: "active", retry_count: 0 });
    expect(await releaseActiveJobs([held])).toBe(1);
    await take(RUNS);
    expect(await jobRow(id)).toMatchObject({ state: "active", retry_count: 0 });
  });

  it("leaves a job alone that failed by itself, or that another worker has", async () => {
    const failed = await takenJob();
    const failedClaim = await claim(failed);
    await fail(failed);
    const taken = await takenJob(JOB_QUEUES.transcribeSegment);
    const takenClaim = await claim(taken);
    await lapse(taken);
    await take(JOB_QUEUES.transcribeSegment);

    const beat = () =>
      db.execute(sql`select heartbeat_on::text as at from pgboss.job where id = ${taken}`);
    const before = await beat();

    await renewJobClaims([failedClaim, takenClaim]);
    expect(await jobRow(failed)).toMatchObject({ state: "retry" });
    expect(await jobRow(taken)).toMatchObject({ state: "active", retry_count: 1 });
    // The other worker's own heartbeats show whether it is alive.
    expect(await beat()).toEqual(before);
  });

  it("leaves a lapsed world job to the campaign's other one, which is running", async () => {
    const lapsed = await takenJob(WORLD, false, "campaign");
    const held = await claim(lapsed);
    await lapse(lapsed);
    expect((await jobRow(lapsed)).state).toBe("retry");
    const boss = await startJobQueue();
    const running = await boss.send(WORLD, {}, { singletonKey: "campaign" });
    await db.execute(
      sql`update pgboss.job set state = 'active', started_on = now() where id = ${running}`,
    );

    await renewJobClaims([held]);
    expect((await jobRow(lapsed)).state).toBe("retry");
    expect((await jobRow(running!)).state).toBe("active");
  });
});

describe("putBackLapsedJob", () => {
  const DEAD = JOB_QUEUES.advanceProcessingRunDead;
  const deadJob = async (name: string = DEAD) =>
    (await rowsOf(name)).find((row) => row.state === "created")!.id;

  it("gives a job whose last attempt lapsed another one, and only the job itself", async () => {
    const id = await takenJob(RUNS, true);
    await lapse(id);
    expect((await jobRow(id)).state).toBe("failed");
    const dead = await deadJob();

    expect(await putBackLapsedJob(DEAD, dead)).toBe(true);
    const back = await jobRow(id);
    expect(back.state).toBe("retry");
    // Delivered again after it was put back, it must not be given up.
    expect(await putBackLapsedJob(DEAD, dead)).toBe(true);
    const taken = await take(RUNS);
    expect(taken.map((job) => job.id)).toEqual([id]);
    expect(await putBackLapsedJob(DEAD, dead)).toBe(true);
    expect((await jobRow(id)).retry_limit).toBe(back.retry_limit);
  });

  it("gives up a job whose last attempt failed", async () => {
    const id = await takenJob(RUNS, true);
    await fail(id);
    expect(await putBackLapsedJob(DEAD, await deadJob())).toBe(false);
    expect((await jobRow(id)).state).toBe("failed");
  });

  it("gives up a job that keeps killing its worker", async () => {
    const id = await takenJob(RUNS, true);
    const dead = async () => {
      const waiting = await deadJob();
      const back = await putBackLapsedJob(DEAD, waiting);
      await db.execute(sql`update pgboss.job set state = 'completed' where id = ${waiting}`);
      return back;
    };
    for (let time = 0; time < LAPSED_PUT_BACKS; time++) {
      await lapse(id);
      expect(await dead()).toBe(true);
      await take(RUNS);
    }
    await lapse(id);
    expect(await dead()).toBe(false);
  });

  it.each([
    [WORLD, JOB_QUEUES.updateCampaignWorldDead],
    [JOB_QUEUES.linkCampaignRecaps, JOB_QUEUES.linkCampaignRecapsDead],
  ])("works for %s, one job per campaign, beside a queued one too", async (name, deadQueue) => {
    const boss = await startJobQueue();
    const id = await takenJob(name, true, "campaign");
    await lapse(id);
    const next = await boss.send(name, {}, { singletonKey: "campaign" });
    expect(await putBackLapsedJob(deadQueue, await deadJob(deadQueue))).toBe(true);
    // The queued one goes on with the campaign.
    expect((await jobRow(id)).state).toBe("failed");
    await boss.cancel(name, next!);
    expect(await putBackLapsedJob(deadQueue, await deadJob(deadQueue))).toBe(true);
    expect((await jobRow(id)).state).toBe("retry");
  });
});
