// When something happened, the way the site writes it: "Dec 19, 2026, 9:42 p.m.".
// timeZone is for tests; pages use the reader's own.
export function formatDateTime(d: Date | string, timeZone?: string): string {
  return new Date(d).toLocaleString("en-CA", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  });
}
