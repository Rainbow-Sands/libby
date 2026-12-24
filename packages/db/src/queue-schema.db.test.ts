import { PgBoss } from "pg-boss";
import postgres from "postgres";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { isDatabaseTrouble, isDatabaseUnreachable } from "./connection-errors.ts";

// pg-boss gives these errors no code, so its own words are all there is to know them
// by. This fails when a new version words them differently.
const SCHEMA = "queue_schema_test";
const sql = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });

const start = async (migrate: boolean): Promise<unknown> => {
  const boss = new PgBoss({
    connectionString: process.env.DATABASE_URL!,
    schema: SCHEMA,
    migrate,
    supervise: false,
    schedule: false,
  });
  boss.on("error", () => {});
  try {
    await boss.start();
    return null;
  } catch (error) {
    return error;
  } finally {
    await boss.stop({ graceful: false }).catch(() => {});
  }
};
const drop = () => sql.unsafe(`drop schema if exists ${SCHEMA} cascade`);
beforeEach(drop);
afterEach(async () => {
  await drop();
});
afterAll(() => sql.end());

it("knows a queue that isn't there, or is older than pg-boss, as the database's trouble", async () => {
  const missing = await start(false);
  expect(missing).toMatchObject({ message: "pg-boss is not installed" });
  expect(await start(true)).toBeNull();
  expect(await start(false)).toBeNull();
  await sql.unsafe(`update ${SCHEMA}.version set version = version - 1`);
  const outdated = await start(false);
  expect(outdated).toMatchObject({ message: "pg-boss database requires migrations" });
  for (const error of [missing, outdated]) {
    expect(isDatabaseTrouble(error)).toBe(true);
    expect(isDatabaseTrouble(new Error("wrapped", { cause: error }))).toBe(true);
    // It answers, so nobody waits for it for ever.
    expect(isDatabaseUnreachable(error)).toBe(false);
  }
});
