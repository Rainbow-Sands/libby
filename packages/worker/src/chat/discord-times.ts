// Discord timestamps in an Ask Libby answer for Discord. The prompt gives each
// session's start as <t:seconds:f> for Libby to copy, and Discord shows it in
// each reader's own zone. Two slips are fixed here before the answer is sent:
// a timestamp wrapped in code formatting, which Discord shows as raw markup,
// and one whose seconds aren't a session's start, which Libby made up or
// changed. That one becomes a plain UTC date, so nobody reads an invented
// moment as if it were in their own zone.

const TIMESTAMP = /<t:(-?\d+)(?::[tTdDfFR])?>/g;
const CODED_TIMESTAMP = /`(<t:-?\d+(?::[tTdDfFR])?>)`/g;

const utcDate = new Intl.DateTimeFormat("en-CA", { dateStyle: "medium", timeZone: "UTC" });

export function tidyDiscordTimestamps(text: string, sessionStarts: Date[]): string {
  const known = new Set(sessionStarts.map((start) => Math.floor(start.getTime() / 1000)));
  return text.replace(CODED_TIMESTAMP, "$1").replace(TIMESTAMP, (token, seconds: string) => {
    const n = Number(seconds);
    if (known.has(n)) return token;
    const date = new Date(n * 1000);
    return Number.isNaN(date.getTime()) ? "" : `${utcDate.format(date)} (UTC)`;
  });
}
