// Error codes that mean the database could not be asked, or was cut off
// before it answered: postgres.js's own, the network's, and Postgres's while
// it starts, stops or has no connection left.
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
  // A query over the limit set by limitQueries.
  "QUERY_TIMEOUT",
  "53300",
  "57P01",
  "57P02",
  "57P03",
]);

// Whether an error came from not reaching the database, rather than from what
// was asked of it. Drizzle wraps the driver's error as the cause.
export function isDatabaseUnreachable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  // Class 08 is Postgres's "connection exception".
  if (typeof code === "string" && (UNREACHABLE_CODES.has(code) || /^08...$/.test(code))) {
    return true;
  }
  if (error instanceof AggregateError && error.errors.some(isDatabaseUnreachable)) return true;
  return isDatabaseUnreachable(error.cause);
}
