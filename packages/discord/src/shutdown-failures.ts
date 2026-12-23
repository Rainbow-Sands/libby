import { isDatabaseUnreachable } from "@rainbot/db";

// How many tries at closing a session must fail on the session itself before
// it is marked failed, and how far apart, so pressing /stop a few times
// doesn't count as several.
const FAILURES = 3;
const FAILURE_INTERVAL_MS = 60_000;

// Tells, for each error that kept one session from being closed, whether to
// give up on it. An unreachable database never counts: nothing is wrong with
// the session then.
export function createShutdownFailures(): (error: unknown) => boolean {
  let failures = 0;
  let last = -Infinity;
  return (error) => {
    if (isDatabaseUnreachable(error)) return false;
    if (Date.now() - last >= FAILURE_INTERVAL_MS) {
      failures++;
      last = Date.now();
    }
    return failures >= FAILURES;
  };
}
