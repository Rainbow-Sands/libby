// How long Node waits for a whole request (`requestTimeout`) before it
// answers 408 and drops it; see server.js. Node's own default is five
// minutes, too short for a session upload, and REQUEST_TIMEOUT (seconds)
// can raise or lower it but never turn it off.

// Three hours: a 10 GB upload (Compose's BODY_SIZE_LIMIT) at about 8 Mbit/s,
// or a typical few-hundred-megabyte session on a slow home connection.
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 3 * 60 * 60;

// A week. Node turns the timeout into nanoseconds in an unsigned 64-bit
// integer, which overflows past about 1.8e10 seconds and would leave an
// arbitrarily short timeout; nothing near that is a sensible setting.
export const MAX_REQUEST_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;

/**
 * Plain digits only, so "1e3", "0x10", "1.5" and " 900 " are refused rather
 * than read the way Number() would read them.
 * @param {string | undefined} value REQUEST_TIMEOUT as set
 * @returns {number} milliseconds
 */
export function requestTimeoutMs(value) {
  if (value === undefined || value === "") return DEFAULT_REQUEST_TIMEOUT_SECONDS * 1000;
  const seconds = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!(seconds > 0 && seconds <= MAX_REQUEST_TIMEOUT_SECONDS)) {
    throw new Error(
      `REQUEST_TIMEOUT must be a whole number of seconds from 1 to ${MAX_REQUEST_TIMEOUT_SECONDS} ` +
        `(a week), not "${value}"`,
    );
  }
  return seconds * 1000;
}
