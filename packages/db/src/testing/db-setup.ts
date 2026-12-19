import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { afterAll, afterEach, beforeEach, inject, vi } from "vitest";
import { closeDb, db } from "../client.ts";
import { stopJobQueue } from "../jobs.ts";
import { lostHolds } from "../stuck-run-check.ts";
import { lostWorldJobs } from "../world-stall-check.ts";
import { databaseUrl, testServerUrl } from "./db-url.ts";

// Each test file gets its own database copied from the migrated template, so
// files run in parallel. The application's lazy client and job queue read
// DATABASE_URL on first use, which is after this runs.
const serverUrl = testServerUrl();
const database = `libby_test_${randomBytes(6).toString("hex")}`;
const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
await admin.unsafe(`create database ${database} template ${inject("templateDatabase")}`);
process.env.DATABASE_URL = databaseUrl(serverUrl, database);

// Registered before anything else can fail, so the copy is always dropped.
afterAll(async () => {
  await stopJobQueue();
  await closeDb();
  await admin.unsafe(`drop database if exists ${database} with (force)`);
  await admin.end();
});

// Every test starts from empty tables and an empty job queue. The queues
// themselves (pgboss.queue) are kept.
const tables = await db.execute<{ name: string }>(
  "select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname = 'public'",
);
const truncate = `truncate ${[...tables.map((row) => row.name), "pgboss.job"].join(", ")} cascade`;

beforeEach(async () => {
  await db.execute(truncate);
  lostHolds.clear();
  lostWorldJobs.clear();
});

afterEach(() => {
  vi.useRealTimers();
});
