import { sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, expect, it } from "vitest";
import { db } from "./client.ts";
import { describeDatabaseError, storedErrorMessage } from "./stored-error.ts";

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
