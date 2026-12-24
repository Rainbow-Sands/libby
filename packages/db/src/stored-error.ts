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
  const chain = causesOf(error);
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

// The same for an error as pg-boss keeps it with a job, whose query, parameters and
// cause are fields of their own. Null when it says nothing.
export function describeKeptError(kept: unknown): string | null {
  const error = revive(kept);
  return error && storedErrorMessage(error);
}

function revive(kept: unknown): Error | null {
  if (typeof kept !== "object" || kept === null) return null;
  const { message, query, params, cause, code, severity } = kept as Record<string, unknown>;
  const inner = revive(cause) ?? undefined;
  if (typeof query === "string" && Array.isArray(params)) {
    return new DrizzleQueryError(query, [], inner);
  }
  if (typeof message !== "string") return null;
  return Object.assign(new Error(message, { cause: inner }), {
    ...(code !== undefined && { code }),
    ...(severity !== undefined && { severity }),
  });
}

// Drizzle's own message without the parameters, as it was stored before
// describeDatabaseError. They come last and may be cut off.
export function withoutParams(stored: string): string {
  return stored.startsWith("Failed query: ") ? stored.split("\nparams: ")[0]! : stored;
}

// An error with its stack and causes, for the log. Always a text: an error's own fields
// can hold what people wrote, such as a query's parameters or what an AI model was sent.
export function errorForLog(error: unknown): string {
  const described = describeDatabaseError(error);
  const chain = causesOf(error);
  if (chain.length === 0) return described ?? String(error);
  if (described === null) {
    return chain.map((one) => one.stack || String(one)).join("\nCaused by: ");
  }
  return [described, ...chain.map((one) => `${one.name}${framesOf(one)}`)].join("\n");
}

// The stack without the message at its top, which may have any number of lines.
function framesOf({ message, stack = "" }: Error): string {
  const at = stack.indexOf(message);
  const frames = at < 0 ? "" : stack.slice(at + message.length);
  return frames.startsWith("\n") ? frames : "";
}

function causesOf(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let at = error; at instanceof Error && !chain.includes(at); at = at.cause) chain.push(at);
  return chain;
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
