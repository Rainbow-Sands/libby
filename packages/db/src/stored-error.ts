import { DrizzleQueryError } from "drizzle-orm/errors";
import { isFromDatabase } from "./connection-errors.ts";

// How the part of a stored error begins that the database said. The web app doesn't
// look for the cause of a failure in what follows (session-failure.ts).
export const DATABASE_ERROR = "Database error: ";

// What a run stores of an error that came from the database, for admins: what the
// database said and its code, then the query. Null for any other error. Drizzle's own
// message has only the query, with its parameters, and those may be anything
// people wrote. So may Postgres's `detail`, which isn't used here.
export function describeDatabaseError(error: unknown): string | null {
  const chain: Error[] = [];
  for (let at = error; at instanceof Error && !chain.includes(at); at = at.cause) chain.push(at);
  // pg-boss's driver has an error of its own for what Postgres answers.
  if (!isFromDatabase(error) && !chain.some((one) => "severity" in one && codeOf(one))) return null;
  const query = chain.find((one) => one instanceof DrizzleQueryError)?.query;
  const others = chain.filter((one) => !(one instanceof DrizzleQueryError));
  const said = others.find((one) => codeOf(one) !== null) ?? others.at(-1);
  const code = said ? codeOf(said) : null;
  const message = said ? withoutValues(said.message, code) : "";
  const reason = !message ? (code ?? "unknown") : code ? `${message} (${code})` : message;
  return `${DATABASE_ERROR}${reason}${query === undefined ? "" : `\nFailed query: ${query}`}`;
}

// The same, or the message of an error that came from elsewhere.
export function storedErrorMessage(error: unknown): string {
  return describeDatabaseError(error) ?? (error instanceof Error ? error.message : String(error));
}

function codeOf(error: Error): string | null {
  const { code } = error as { code?: unknown };
  return typeof code === "string" && code ? code : null;
}

// Postgres quotes the value in its message when that is what is wrong (class 22), and
// Node when a parameter has a type that can't be sent.
function withoutValues(message: string, code: string | null): string {
  let text = message;
  if (code && /^22...$/.test(code)) text = text.replace(/".*"/s, '"…"').replace(/: .*/s, "");
  if (code?.startsWith("ERR_")) text = text.replace(/\s*Received .*/s, "");
  return text.replace(/\bpostgres(ql)?:\/\/\S+/gi, "…").trim();
}
