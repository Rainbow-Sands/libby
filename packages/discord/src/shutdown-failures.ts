import { isDatabaseTrouble, isDatabaseUnreachable } from "@rainbot/db";
import { momentAgo, msSince, type Moment } from "./time-passed.ts";

// How many tries at closing a session must fail on the session itself before
// it is marked failed, and how far apart, so pressing /stop a few times
// doesn't count as several.
const FAILURES = 3;
const FAILURE_INTERVAL_MS = 60_000;

// For how long a database that is there but fails isn't held against a session. It
// may never get well for this one, which then has to end.
export const DATABASE_TROUBLE_LIMIT_MS = 6 * 60 * 60_000;

// Tells, for each error of one session, whether it is only the database's. One that
// can't be reached always is; other trouble with it, such as a missing table, is for
// a limited time from the first.
export function createDatabaseFaults(): (error: unknown) => boolean {
  let since: Moment | null = null;
  return (error) => {
    if (isDatabaseUnreachable(error)) return true;
    if (!isDatabaseTrouble(error)) return false;
    since ??= momentAgo();
    return msSince(since) < DATABASE_TROUBLE_LIMIT_MS;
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
