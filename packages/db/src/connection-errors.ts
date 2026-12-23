import postgres from "postgres";

// Error codes that mean the database could not be asked, or was cut off
// before it answered: postgres.js's own, the network's, and Postgres's while
// it starts, stops, has no connection left, or ended a transaction it heard
// nothing more of (25P03).
const UNREACHABLE_CODES = new Set([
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
  "53300",
  "57P01",
  "57P02",
  "57P03",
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
