import { sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, expect, it } from "vitest";
import { db } from "./client.ts";
import { getFailedRegeneration, getLatestRunError, getLatestRunErrors } from "./queries.ts";
import { listSessionProblems } from "./session-problems.ts";
import { campaign, session } from "./testing/world-fixtures.ts";
import { JOB_QUEUES, startJobQueue } from "./jobs.ts";
import {
  describeDatabaseError,
  describeKeptError,
  errorForLog,
  storedErrorMessage,
} from "./stored-error.ts";

const SECRET = "what Alice said";
const client = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
afterAll(() => client.end());
const failure = (work: PromiseLike<unknown>) =>
  Promise.resolve(work).then(
    () => null,
    (error: unknown) => error,
  );

it.each([
  [
    "a missing table",
    sql`select ${SECRET}::text from no_such_table`,
    'Database error: relation "no_such_table" does not exist (42P01)\nFailed query: select $1::text from no_such_table',
  ],
  [
    "a value of the wrong type, which Postgres quotes",
    sql`select ${SECRET}::uuid`,
    "Database error: invalid input syntax for type uuid (22P02)\nFailed query: select $1::uuid",
  ],
  [
    "a number out of range, which it quotes in the middle",
    sql`select ${"98765432109"}::int`,
    'Database error: value "…" is out of range for type integer (22003)\nFailed query: select $1::int',
  ],
  [
    "a broken pattern, which it repeats without quotes",
    sql`select 'a' ~ ${`(${SECRET}`}::text`,
    "Database error: invalid regular expression (2201B)\nFailed query: select 'a' ~ $1::text",
  ],
])("says what is wrong first, and no value: %s", async (_what, query, expected) => {
  const error = await failure(db.execute(query));
  // Drizzle's own message has the parameters.
  expect((error as Error).message).toContain("params: ");
  expect(describeDatabaseError(error)).toBe(expected);
  expect(storedErrorMessage(new Error("could not close it", { cause: error }))).toBe(expected);
});

it("leaves out the row that a constraint refused", async () => {
  await client`create temporary table told (line text unique check (length(line) < 40))`;
  await client`insert into told values (${SECRET})`;
  for (const [line, code] of [
    [SECRET, "23505"],
    [SECRET.repeat(5), "23514"],
  ] as const) {
    const error = await failure(client`insert into told values (${line})`);
    expect(JSON.stringify(error)).toContain(SECRET);
    expect(describeDatabaseError(error)).toMatch(
      new RegExp(`^Database error: .*"told.*\\(${code}\\)$`),
    );
    expect(describeDatabaseError(error)).not.toContain(SECRET);
  }
});

it("says the same of an error that pg-boss kept with a job, and nothing private in the log", async () => {
  const error = await failure(db.execute(sql`select ${SECRET}::text from no_such_table`));
  const said =
    'Database error: relation "no_such_table" does not exist (42P01)\nFailed query: select $1::text from no_such_table';
  const boss = await startJobQueue();
  const queue = JOB_QUEUES.linkCampaignRecaps;
  await boss.send(queue, { campaignId: "campaign-1" });
  const [job] = await boss.fetch(queue);
  await boss.fail(queue, job!.id, error as object);
  const [kept] = await db.execute<{ output: unknown }>(
    sql`select output from pgboss.job where id = ${job!.id}`,
  );
  expect(JSON.stringify(kept!.output)).toContain(SECRET);
  expect(describeKeptError(kept!.output)).toBe(said);

  const logged = errorForLog(new Error("could not close it", { cause: error }));
  expect(logged.startsWith(`${said}\n`)).toBe(true);
  expect(logged).toContain("stored-error.db.test.ts:");
  expect(logged).not.toContain(SECRET);
});

it("shows a run that failed earlier without the parameters its error still has", async () => {
  const sessionId = await session(await campaign(), 1);
  await db.execute(sql`insert into processing_runs (id, session_id, kind, status, error, finished_at)
    values (gen_random_uuid(), ${sessionId}, 'inference', 'failed',
      ${`Error: Failed query: select $1\nparams: ${SECRET}\n    at one (file.ts:1:1)`}, now())`);
  const shown = "Error: Failed query: select $1";
  expect(await getLatestRunError(sessionId)).toBe(shown);
  expect(await getLatestRunErrors([sessionId])).toEqual(new Map([[sessionId, shown]]));
  expect(await getFailedRegeneration(sessionId)).toMatchObject({ error: shown });
  await db.execute(sql`update sessions set status = 'failed' where id = ${sessionId}`);
  expect(await listSessionProblems()).toEqual([
    expect.objectContaining({ sessionId, error: shown }),
  ]);
});
