import { isDatabaseTrouble, isDatabaseUnreachable } from "@rainbot/db";

// How many tries at closing a session must fail on the session itself before
// it is marked failed, and how far apart, so pressing /stop a few times
// doesn't count as several.
const FAILURES = 3;
const FAILURE_INTERVAL_MS = 60_000;

// For how long, in all, a database that is there but fails isn't held against a session. It
// may never get well for this one, which then has to end.
export const DATABASE_TROUBLE_LIMIT_MS = 6 * 60 * 60_000;

// Tells, for each error of one session, whether it is only the database's. One that
// can't be reached always is; other trouble with it, such as a missing table, is for
// a limited time. That is all such time together, so that trouble that comes and goes
// ends too: from each such error until the next error of any kind. Time in which the
// database was away or fine isn't part of it. To be asked about every error.
export function createDatabaseFaults(): (error: unknown) => boolean {
  let spentMs = 0;
  // When the last error was such trouble.
  let troubleSince: number | null = null;
  return (error) => {
    const now = performance.now();
    if (troubleSince !== null) spentMs += now - troubleSince;
    const away = isDatabaseUnreachable(error);
    const trouble = !away && isDatabaseTrouble(error);
    troubleSince = trouble ? now : null;
    return away || (trouble && spentMs < DATABASE_TROUBLE_LIMIT_MS);
  };
}

// Tells, for each error that kept one session from being closed, whether to
// give up on it. Trouble with the database doesn't count: nothing is wrong with
// the session then.
export function createShutdownFailures(): (error: unknown) => boolean {
  const isDatabasesFault = createDatabaseFaults();
  let failures = 0;
  let last = -Infinity;
  return (error) => {
    if (isDatabasesFault(error)) return false;
    if (Date.now() - last >= FAILURE_INTERVAL_MS) {
      failures++;
      last = Date.now();
    }
    return failures >= FAILURES;
  };
}
