import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";

// What a database says that takes nobody's work, whatever it is: it is read
// only (a failover can end on such a server, and a full disk can make one of
// it), refuses the user or the password, doesn't have Libby's database or
// dropped it, has no connection left, or is starting or stopping. No query of
// Libby's brings one of these about.
const REFUSING_CODES = new Set(["25006", "28000", "28P01", "3D000", "53300", "57P03", "57P04"]);

// Error codes that mean the database could not be asked, or was cut off
// before it answered: postgres.js's own, the network's, and Postgres's while
// it refuses everyone, stops, or ended a transaction it heard nothing more of
// (25P03).
const UNREACHABLE_CODES = new Set([
  ...REFUSING_CODES,
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "CONNECT_TIMEOUT",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "25P03",
  "57P01",
  "57P02",
]);

// What pg, which pg-boss uses, says of the same without a code. Its time limit
// can't tell a slow answer from none, but the queue's queries are quick.
const UNREACHABLE_MESSAGES = new Set([
  "Client has encountered a connection error and is not queryable",
  "Client was closed and is not queryable",
  "Connection terminated",
  "Connection terminated due to connection timeout",
  "Connection terminated unexpectedly",
  "Query read timeout",
  "timeout exceeded when trying to connect",
  "timeout expired",
]);

// Whether an error came from not reaching the database, rather than from what
// was asked of it. Drizzle wraps the driver's error as the cause.
export function isDatabaseUnreachable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  // A query over the limit set by limitQueries. Its cause is Postgres's own
  // error when Postgres answered that it canceled it: slow, or waiting for a
  // lock, but there.
  if (code === "QUERY_TIMEOUT") return !(error.cause instanceof postgres.PostgresError);
  // Class 08 is Postgres's "connection exception".
  if (typeof code === "string" && (UNREACHABLE_CODES.has(code) || /^08...$/.test(code))) {
    return true;
  }
  if (UNREACHABLE_MESSAGES.has(error.message)) return true;
  if (error instanceof AggregateError && error.errors.some(isDatabaseUnreachable)) return true;
  return isDatabaseUnreachable(error.cause);
}

// Whether the connection it runs on takes no changes, for readOnlyError.
export const READ_ONLY_QUERY =
  "select current_setting('transaction_read_only') = 'on' as read_only";

export function readOnlyError(): Error {
  return Object.assign(new Error("the database is read only"), { code: "25006" });
}

// Whether the database answered that it takes nobody's work now. Unlike a lost
// connection, that is never the work's own doing.
export function isDatabaseRefusing(error: unknown): boolean {
  return anyOf(error, (one) => REFUSING_CODES.has((one as { code?: string }).code ?? ""));
}

// Whether that is so of an error, one of its causes, or one that it stands for. Also
// ends for an error that is its own cause.
function anyOf(error: unknown, is: (one: Error) => boolean): boolean {
  const seen = new Set<Error>();
  const left = [error];
  while (left.length) {
    const one = left.pop();
    if (!(one instanceof Error) || seen.has(one)) continue;
    if (is(one)) return true;
    seen.add(one);
    left.push(one.cause);
    if (one instanceof AggregateError && Array.isArray(one.errors)) left.push(...one.errors);
  }
  return false;
}

// Classes of Postgres's errors that are about the database itself, whatever was
// asked of it: a table, column or right that is missing, a full disk, no memory, a lock
// that others hold, a damaged file. What a row holds or breaks (22 and 23) isn't.
const DATABASE_CLASSES = /^(0A|25|28|3D|3F|40|42|53|55|57|58|F0|XX)[0-9A-Z]{3}$/;

// What pg-boss says, without a code, when the queue's tables are missing or older than
// it is (contractor.js): db-migrate hasn't run yet. queue-schema.db.test.ts has it
// say both.
const QUEUE_SCHEMA_MESSAGES = new Set([
  "pg-boss is not installed",
  "pg-boss database requires migrations",
]);

// Whether an error says that something is wrong with the database, there or not,
// rather than with the rows that were asked about.
export function isDatabaseTrouble(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as { code?: unknown };
  return (
    isDatabaseUnreachable(error) ||
    (typeof code === "string" && DATABASE_CLASSES.test(code)) ||
    QUEUE_SCHEMA_MESSAGES.has(error.message) ||
    isDatabaseTrouble(error.cause)
  );
}

// Whether Postgres canceled a query, usually one that waited for a lock longer
// than limitQueries allows. Its transaction was rolled back, unless what was
// canceled was the answer to its commit.
export function isQueryCanceled(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (error as { code?: unknown }).code === "57014" || isQueryCanceled(error.cause);
}

// Whether an error says itself that it came from the database. Not every one
// does: one whose address couldn't be looked up when a transaction began looks
// like that of any other server (isDatabaseUnreachable is true of those too).
export function isFromDatabase(error: unknown): boolean {
  return anyOf(error, (one) => {
    const { code, port } = one as { code?: unknown; port?: unknown };
    return (
      // A connection refused or cut off by the network names where it went.
      (port !== undefined && Number(port) === databasePort()) ||
      UNREACHABLE_MESSAGES.has(one.message) ||
      one instanceof DrizzleQueryError ||
      one instanceof postgres.PostgresError ||
      // Postgres's own, as pg reports them.
      (typeof code === "string" &&
        (REFUSING_CODES.has(code) || /^(CONNECTION_|CONNECT_TIMEOUT$|QUERY_TIMEOUT$)/.test(code)))
    );
  });
}

function databasePort(): number {
  const url = process.env.DATABASE_URL;
  return Number((url && URL.canParse(url) && new URL(url).port) || 5432);
}
