import { DrizzleQueryError } from "drizzle-orm/errors";
import { isFromDatabase } from "./connection-errors.ts";

// How the part of a stored error begins that the database said. The web app doesn't
// look for the cause of a failure in what follows (session-failure.ts).
export const DATABASE_ERROR = "Database error: ";

// Instead of an error that can't be described: one whose fields throw, or aren't what they
// are in every other one.
export const UNPRINTABLE = "an error that Libby can't print";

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
  try {
    return describeDatabaseError(error) ?? (error instanceof Error ? error.message : String(error));
  } catch {
    return UNPRINTABLE;
  }
}

// The same for an error as pg-boss keeps it with a job, whose query, parameters and
// cause are fields of their own. Null when it says nothing.
export function describeKeptError(kept: unknown): string | null {
  const error = revive(kept);
  return error && storedErrorMessage(error);
}

// An error that pg-boss hands over as an object with its fields, which the log would
// print in full. Never throws.
export function errorFromFields(given: unknown): Error {
  try {
    if (given instanceof Error) return given;
    const error = revive(given) ?? new Error("pg-boss gave no reason");
    error.message = error.message.replace(WORKER_SUFFIX, "");
    const { message, stack } = (given ?? {}) as { message?: unknown; stack?: unknown };
    if (typeof stack !== "string") return error;
    // The frames are found by the message before them (framesOf).
    const own = typeof message === "string" ? stack.replace(message, () => error.message) : stack;
    return Object.assign(error, { stack: own });
  } catch {
    return new Error(UNPRINTABLE);
  }
}

// What pg-boss adds to the message of an error in one of its workers.
const WORKER_SUFFIX = / \(Queue: ([^\s,()]+), Worker: [\w-]+\)$/;

// The queue that it names, if it is one of these: the rest of the message may hold
// what people wrote. Never throws.
export function queueOf(given: unknown, queues: readonly string[]): string | null {
  try {
    const { message } = given as { message?: unknown };
    const name = typeof message === "string" ? WORKER_SUFFIX.exec(message)?.[1] : undefined;
    return queues.find((queue) => queue === name) ?? null;
  } catch {
    return null;
  }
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

// An error stored before describeDatabaseError, without the parameters. They come
// last in Drizzle's own message, with only the stack after them, and may be cut off.
export function withoutParams<T extends string | null>(stored: T): T {
  return (stored && stored.replace(/(Failed query: .*?)\nparams: .*/s, "$1")) as T;
}

// An error with its stack and causes, for the log. Always a text: an error's own fields
// can hold what people wrote, such as a query's parameters or what an AI model was sent.
// Nor does it have what a model answered, which some messages quote (messageForLog).
//
// Never throws, as most log lines are in a catch: whatever comes after them would be
// skipped, or the bot would end in the middle of a recording. An error that can't be
// described isn't printed at all.
export function errorForLog(error: unknown): string {
  try {
    return describe(error);
  } catch {
    return UNPRINTABLE;
  }
}

// `within`: the errors that this one is a part of (partsOf).
function describe(error: unknown, within: Error[] = [], depth = 0): string {
  const described = describeDatabaseError(error);
  const chain = causesOf(error);
  if (chain.length === 0) return described ?? String(error);
  if (described === null) {
    return chain.map((_, at) => withStack(chain, at, true, within, depth)).join("\nCaused by: ");
  }
  const query = chain.findIndex((one) => one instanceof DrizzleQueryError || codeOf(one) !== null);
  return [
    described,
    ...chain.map((one, at) => {
      // Whoever wrapped it may have said more, unless with the same words.
      const own = at < query && !chain.slice(at + 1).some((of) => one.message.includes(of.message));
      return withStack(chain, at, own, within, depth);
    }),
  ].join("\n");
}

function withStack(
  chain: Error[],
  at: number,
  withMessage: boolean,
  within: Error[],
  depth: number,
): string {
  const one = chain[at]!;
  const message = withMessage ? messageForLog(one, chain.slice(at + 1)) : "";
  const { code, status, statusCode, method, $metadata } = one as unknown as Record<string, unknown>;
  // Discord's errors have the first two, and the storage's the last.
  const http = ($metadata as { httpStatusCode?: unknown } | undefined)?.httpStatusCode;
  const facts = Object.entries({ code, status, statusCode, method, path: discordPath(one), http })
    .filter(([, value]) => typeof value === "string" || typeof value === "number")
    .filter(([, value]) => withMessage && !`${one.name} ${message}`.includes(String(value)))
    .map(([name, value]) => `${name}: ${value}`);
  return (
    `${one.name}${message && `: ${message}`}${facts.length ? ` { ${facts.join(", ")} }` : ""}` +
    `${framesOf(one)}${partsOf(one, [...within, ...chain], depth)}`
  );
}

// Which of Discord's addresses an error is about. Some hold a token, so only words and ids are kept.
function discordPath(error: Error): string | undefined {
  const { url } = error as { url?: unknown };
  if (typeof url !== "string" || !url.startsWith("https://discord.com/api/")) return undefined;
  const parts = new URL(url).pathname.split("/");
  return parts.map((part) => (/^(@?[a-z-]{0,20}|v?\d{1,20})$/.test(part) ? part : "…")).join("/");
}

// `messageForLog` on an error is what its class wants logged instead of its message.
function messageForLog(error: Error, causes: Error[]): string {
  const { messageForLog: own } = error as { messageForLog?: unknown };
  if (typeof own === "string") return own;
  const text = [error, ...causes].reduce((said, one) => {
    const kept = withoutAnswer(one);
    return kept === one.message ? said : said.replaceAll(one.message, () => kept);
  }, error.message);
  return withoutParams(text);
}

// The AI library quotes a model's answer that it can't read, and JSON.parse its start.
function withoutAnswer({ name, message }: Error): string {
  if (/^AI_(JSONParse|TypeValidation)Error$/.test(name)) {
    return message.replace(/:? (Text|Value): .*/s, "");
  }
  if (name === "SyntaxError" && /\bJSON\b/.test(message)) return "not valid JSON";
  return message;
}

// The errors that one stands for, such as a refused connection to each of two addresses.
// Not those it is itself a part of, nor further in than any real one goes: ones that hold
// each other take twice as long with every level.
function partsOf(error: Error, within: Error[], depth: number): string {
  if (!(error instanceof AggregateError) || depth >= MAX_DEPTH) return "";
  return error.errors
    .filter((one) => !within.includes(one))
    .map((one) => `\n  of: ${describe(one, within, depth + 1).replaceAll("\n", "\n  ")}`)
    .join("");
}

// The stack without the message at its top, which may have any number of lines.
function framesOf({ message, stack = "" }: Error): string {
  if (!message) return stack.match(/\n +at .*/s)?.[0] ?? "";
  const at = stack.indexOf(message);
  const frames = at < 0 ? "" : stack.slice(at + message.length);
  return frames.startsWith("\n") ? frames : "";
}

// Far more than any real error has.
const MAX_CAUSES = 50;
const MAX_DEPTH = 3;

function causesOf(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let at = error; at instanceof Error && !chain.includes(at); at = at.cause) {
    chain.push(at);
    if (chain.length === MAX_CAUSES) break;
  }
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
