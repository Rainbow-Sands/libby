// The reader's time zone travels in a `tz` cookie, set by the browser (see
// `useReaderTimeZone` in `$lib/reader-time.svelte`) so the server can render
// times in it, and with every Ask Libby question. Both come from the browser,
// so the server accepts only a real IANA zone name.

export const TIME_ZONE_COOKIE = "tz";

// "UTC", "America/St_Johns", "America/Argentina/Buenos_Aires", "Etc/GMT+5".
// Intl also takes offsets such as "+05:00", which are not zone names.
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

// The zone name, or null for anything that isn't a time zone Intl knows.
export function parseTimeZone(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64 || !ZONE_NAME.test(value)) return null;
  try {
    // Throws a RangeError for a zone Intl doesn't know.
    const formatter = new Intl.DateTimeFormat("en", { timeZone: value });
    return formatter.resolvedOptions().timeZone ? value : null;
  } catch {
    return null;
  }
}
