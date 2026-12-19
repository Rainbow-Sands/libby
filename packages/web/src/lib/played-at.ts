// The upload page's "Played on" field: a datetime-local value in the
// browser's own time zone.

export function localDateTime(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

// What the field starts with: the date a failed per-player upload sent, which
// the action hands back so the person doesn't enter it again, else now.
export function initialPlayedAt(sent: unknown, now: Date): string {
  if (typeof sent === "string") {
    const played = new Date(sent);
    if (!Number.isNaN(played.getTime())) return localDateTime(played);
  }
  return localDateTime(now);
}
