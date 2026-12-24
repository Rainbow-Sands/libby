import { errorForLog, UNPRINTABLE } from "./stored-error.ts";

const LEVELS = ["debug", "error", "info", "log", "warn"] as const;

// From here on the log has only the text of an error, its causes and stacks
// (errorForLog). Node prints an error's other fields too, and those hold a query's
// parameters or what an AI model was sent: transcripts, recaps and questions, in a
// log that is copied elsewhere more easily than the database. For the services'
// entrypoints, before anything can fail.
export function keepLogPrivate(): void {
  for (const level of LEVELS) {
    const write = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const texts = args.map(withoutError);
      // The first one is a format, in which an error's own % means nothing.
      if (texts[0] !== args[0]) write("%s", ...texts);
      else write(...texts);
    };
  }
  // Node prints what nobody caught by itself, before it exits the same way.
  process.on("uncaughtException", (error) => {
    try {
      console.error("Uncaught error, exiting:", error);
    } finally {
      process.exit(1);
    }
  });
}

// What isn't an error stays as it is.
function withoutError(arg: unknown): unknown {
  try {
    return arg instanceof Error ? errorForLog(arg) : arg;
  } catch {
    // Asking what it is can fail too.
    return UNPRINTABLE;
  }
}
