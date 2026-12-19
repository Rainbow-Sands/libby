// How the site writes a moment in time. Every page formats wall-clock times
// through these, in the reader's time zone: pages get the zone from
// `readerTimeZone()` (`$lib/reader-time.svelte`), and the `LocalTime` component
// wraps the result in a `<time datetime>`. Elapsed offsets into a session
// ("1:02:03 in") are not wall-clock times and don't belong here.

export const DATE_FORMATS = {
  // "Dec 19"
  dayMonth: { month: "short", day: "numeric" },
  // "Dec 19, 2026"
  date: { year: "numeric", month: "short", day: "numeric" },
  // "December 2026"
  monthYear: { year: "numeric", month: "long" },
  // "9:42 p.m."
  time: { hour: "numeric", minute: "2-digit" },
  // "Dec 19, 9:42 p.m."
  dayMonthTime: { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  // "Dec 19, 2026, 9:42 p.m."
  dateTime: { dateStyle: "medium", timeStyle: "short" },
  // "December 19, 2026 at 9:42 p.m."
  longDateTime: { dateStyle: "long", timeStyle: "short" },
  // "Saturday, December 19, 2026 at 9:42:00 p.m. Newfoundland Standard Time",
  // for a hover title that leaves no doubt.
  full: { dateStyle: "full", timeStyle: "full" },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;

export type DateFormat = keyof typeof DATE_FORMATS;

const formatters = new Map<string, Intl.DateTimeFormat>();

// `timeZone` is an IANA name; undefined means the runtime's own zone, which in
// the browser is the reader's. The server renders "UTC" (see reader-time).
export function formatDate(
  d: Date | string | number,
  format: DateFormat,
  timeZone?: string,
): string {
  const key = `${format}|${timeZone ?? ""}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", { ...DATE_FORMATS[format], timeZone });
    formatters.set(key, formatter);
  }
  return formatter.format(new Date(d));
}

// When something happened, the way the site writes it: "Dec 19, 2026, 9:42 p.m.".
export function formatDateTime(d: Date | string | number, timeZone?: string): string {
  return formatDate(d, "dateTime", timeZone);
}

// Whether two moments fall on the same calendar day in a time zone.
export function sameDay(a: Date | string | number, b: Date | string | number, timeZone?: string) {
  return formatDate(a, "date", timeZone) === formatDate(b, "date", timeZone);
}
