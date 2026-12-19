import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { PgBoss } from "pg-boss";
import postgres from "postgres";
import type { TestProject } from "vitest/node";
import { pgConnectionString } from "../connection.ts";
import { databaseUrl, testServerUrl } from "./db-url.ts";

declare module "vitest" {
  export interface ProvidedContext {
    templateDatabase: string;
  }
}

// Migrates one template database per test run (Drizzle, then pg-boss and its
// queues), which every test file copies. A random name keeps concurrent runs
// against one server apart.
export default async function setup(project: TestProject) {
  const serverUrl = testServerUrl();
  const template = `libby_test_template_${randomBytes(6).toString("hex")}`;
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${template}`);
  const drop = async () => {
    await admin.unsafe(`drop database if exists ${template} with (force)`);
    await admin.end();
  };
  try {
    await migrateTemplate(databaseUrl(serverUrl, template));
  } catch (error) {
    await drop();
    throw error;
  }

  project.provide("templateDatabase", template);
  return drop;
}

async function migrateTemplate(templateUrl: string): Promise<void> {
  const client = postgres(pgConnectionString(templateUrl), { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(client), {
      migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)),
    });
  } finally {
    await client.end();
  }

  // pg-boss installs its schema as migrate-pg-boss.ts does on deploy; the
  // application then creates its queues.
  const installer = new PgBoss({
    connectionString: pgConnectionString(templateUrl),
    schedule: false,
    supervise: false,
    useListenNotify: false,
    max: 1,
  });
  await installer.start();
  await installer.stop({ graceful: true });

  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = templateUrl;
  try {
    const { startJobQueue, stopJobQueue } = await import("../jobs.ts");
    await startJobQueue();
    await stopJobQueue();
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
}
