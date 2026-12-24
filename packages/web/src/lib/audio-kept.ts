// What the pages say about the bucket's limit on audio (AUDIO_KEEP_DAYS). Every
// text here is for when there is one: without it, the pages promise what they
// always did. Safe for the browser: only types come from @rainbot/db.
import type { AudioKept } from "@rainbot/db";
import { plural } from "./billing.ts";

// "January 14" or "Jan 14". The date is a day and not a moment, the same for
// every reader (audioKept in @rainbot/db), so no time zone applies to it.
export function keptUntil(until: string, month: "long" | "short" = "long"): string {
  return new Intl.DateTimeFormat("en-US", { month, day: "numeric", timeZone: "UTC" }).format(
    new Date(`${until}T00:00:00Z`),
  );
}

export function keepsFor(days: number): string {
  return plural(days, "day");
}

// The end of a notice about a session that waits, whatever it waits for.
export function audioKeptNote({ days, until, passed }: AudioKept): string | null {
  if (!until) return null;
  return passed
    ? `She keeps audio for ${keepsFor(days)}, so some of this session's may be gone.`
    : `She has all of its audio until ${keptUntil(until)}.`;
}

// The same as a few words, for the campaign's list.
export function audioKeptSummary({ until, passed }: AudioKept): string | null {
  if (!until) return null;
  return passed ? "Audio may be gone" : `Audio kept until ${keptUntil(until, "short")}`;
}
