import { inArray, sql, type SQL } from "drizzle-orm";
import { db } from "./client.ts";
import { serviceSettings, sessionSegments } from "./schema.ts";
import type { LibbyService, SessionStatus } from "./domain.ts";
import {
  TRACK_BREAKS_FFMPEG,
  TRACK_RECORDING_GONE,
  TRACK_SPLIT_EXHAUSTED,
} from "./unsplit-tracks.ts";

// AUDIO_KEEP_DAYS: how many days a rule on the audio bucket keeps a file. Libby
// deletes nothing by it. It is what the pages and messages say, and what tells
// audio that expired from audio that shouldn't be missing.

const DAY_MS = 24 * 60 * 60_000;

// The reminder goes out this many days before the last safe day, so a limit that
// is no longer than that leaves no room for one.
export const AUDIO_REMINDER_DAYS = 7;

export type AudioLimitProblem =
  | { kind: "invalid"; value: string }
  | { kind: "short"; days: number };

export interface AudioLimit {
  // Null without a limit, or when the value can't be understood.
  days: number | null;
  problem: AudioLimitProblem | null;
}

// No value stops a service: that would stop recordings.
export function parseAudioKeepDays(value: string | undefined): AudioLimit {
  const text = value?.trim() ?? "";
  if (text === "") return { days: null, problem: null };
  const days = /^\d{1,5}$/.test(text) ? Number(text) : 0;
  if (days < 1) return { days: null, problem: { kind: "invalid", value: text } };
  return { days, problem: days <= AUDIO_REMINDER_DAYS ? { kind: "short", days } : null };
}

export function audioLimit(): AudioLimit {
  return parseAudioKeepDays(process.env.AUDIO_KEEP_DAYS);
}

export function keepDaysText(days: number): string {
  return `${days} day${days === 1 ? "" : "s"}`;
}

export interface AudioKept {
  days: number;
  // The last day on which all of the audio is certainly there, wherever it is
  // read: "2027-01-14". Null while the session is still recording.
  until: string | null;
  // That day is over, so some of the audio may be gone.
  passed: boolean;
}

// One date for everybody, so the pages and Discord agree: the last day that is
// over everywhere on Earth (noon UTC of the next day) by the time the oldest
// file may go.
function dateEnd(from: Date, days: number): number {
  const goes = from.getTime() + days * DAY_MS;
  return Math.floor((goes - DAY_MS / 2) / DAY_MS) * DAY_MS + DAY_MS / 2;
}

// `from` is audioKeptFromSql's: null when no audio is needed any more.
export function audioKept(
  from: Date | null,
  days: number | null = audioLimit().days,
  now = new Date(),
): AudioKept | null {
  if (!from || days === null) return null;
  const end = dateEnd(from, days);
  return {
    days,
    until: new Date(end - 1.5 * DAY_MS).toISOString().slice(0, 10),
    passed: now.getTime() >= end,
  };
}

// What a session's page says of its audio while it waits. Null when nothing
// should be said: there is no limit, or Libby needs no audio of it any more. A
// finished session waits for its world update or a rewrite, and keeps the
// transcript it has.
export function sessionAudioKept(status: SessionStatus, from: Date | null): AudioKept | null {
  const { days } = audioLimit();
  if (days === null || status === "done" || status === "failed") return null;
  if (status === "recording" || status === "closing") return { days, until: null, passed: false };
  return audioKept(from, days);
}

// Days until `kept.until` is over, less than 0 once it is.
export function daysLeft(from: Date, days: number, now = new Date()): number {
  return (dateEnd(from, days) - now.getTime()) / DAY_MS;
}

// Whether audio stored at `from` has expired by now, going by the setting: the
// exact moment, not the day the pages show, which is earlier.
export function hasExpired(from: Date, days: number, now = new Date()): boolean {
  return now.getTime() >= from.getTime() + days * DAY_MS;
}

// When the clip in scope, of the session in scope, was stored, or earlier.
export function clipStoredSql(): SQL<Date> {
  return sql`("session_segments"."created_at" - ${uploadSlack()})`.mapWith(
    sessionSegments.createdAt,
  ) as SQL<Date>;
}

// An uploaded file is stored before its row is written; an upload may take
// hours. The bot registers a clip before it saves it.
const uploadSlack = () =>
  sql`case when "sessions"."source" = 'discord' then interval '0' else interval '1 day' end`;

// When the oldest file that Libby still needs of the session in scope as
// sessions was stored, or earlier. It needs the audio of clips without a
// transcription, and a recording of the whole table until its voices are found.
// Null when she needs none. `needed` says which clips count.
export function audioKeptFromSql(needed = needsAudioSql()): SQL<Date | null> {
  return sql`(case
    when "sessions"."source" = 'room' and "sessions"."recording_object_key" is not null
      and not exists (
        select 1 from "session_segments" where "session_segments"."session_id" = "sessions"."id"
      )
    then (
      select min("first_run"."created_at") from "processing_runs" "first_run"
      where "first_run"."session_id" = "sessions"."id"
    )
    else (
      select min("session_segments"."created_at") from "session_segments"
      where "session_segments"."session_id" = "sessions"."id" and ${needed}
    )
  end - ${uploadSlack()})`.mapWith(sessionSegments.createdAt) as SQL<Date | null>;
}

// Whether the clip in scope has audio that Libby still has to transcribe.
// These name their columns by hand, since drizzle leaves the table out in a
// select from one table.
export function needsAudioSql(): SQL<boolean> {
  return sql<boolean>`("session_segments"."audio_status" in ('ready', 'recording')
    and "session_segments"."transcript" is null
    and "session_segments"."transcription_status" is distinct from 'completed')`;
}

// The same for a run that an admin starts, which also cuts the players' tracks
// again that weren't cut, that storage didn't have or that break ffmpeg
// (unsplitTrackSql).
export function retryNeedsAudioSql(): SQL<boolean> {
  return sql<boolean>`(${needsAudioSql()} or ("session_segments"."audio_status" = 'failed'
    and coalesce("session_segments"."error" in (${TRACK_SPLIT_EXHAUSTED}, ${TRACK_RECORDING_GONE},
      ${TRACK_BREAKS_FFMPEG}), false)))`;
}

// --- What each service was started with ---

// Kept so that the failures page can say when they differ. An invalid value
// counts as no limit.
export async function saveServiceSettings(service: LibbyService): Promise<void> {
  const values = { audioKeepDays: audioLimit().days, startedAt: new Date() };
  await db
    .insert(serviceSettings)
    .values({ service, ...values })
    .onConflictDoUpdate({ target: serviceSettings.service, set: values });
}

export interface ServiceAudioLimit {
  service: LibbyService;
  days: number | null;
}

// Every service's limit when they don't all have the same, else null.
export async function getDifferingAudioLimits(): Promise<ServiceAudioLimit[] | null> {
  const rows = await db
    .select({ service: serviceSettings.service, days: serviceSettings.audioKeepDays })
    .from(serviceSettings)
    .where(inArray(serviceSettings.service, ["web", "worker", "discord"]));
  return new Set(rows.map(({ days }) => days)).size > 1 ? rows : null;
}

// What a service does at its start: a line in its log for a value that needs a
// look, and its value for the others to compare. Never throws, since nothing may
// keep a service from starting over this.
export async function announceAudioLimit(service: LibbyService): Promise<void> {
  const { problem } = audioLimit();
  if (problem) {
    const { title, text } = audioLimitWarning(problem);
    console.warn(`[audio] ${title}. ${text}`);
  }
  try {
    await saveServiceSettings(service);
  } catch (error) {
    console.error("[audio] could not save this service's AUDIO_KEEP_DAYS:", error);
  }
}

// For the log and the failures page.
export function audioLimitWarning(problem: AudioLimitProblem): { title: string; text: string } {
  if (problem.kind === "invalid") {
    return {
      title: "Audio limit not understood",
      text: `AUDIO_KEEP_DAYS is "${problem.value}", but it must be a whole number, like 30. Until it's fixed, Libby acts as if there were no limit: she shows no dates and sends no reminders.`,
    };
  }
  return {
    title: `Audio is kept for only ${keepDaysText(problem.days)}`,
    text: `Libby can't remind anyone ${AUDIO_REMINDER_DAYS} days before it goes, so she sends no reminders. Sessions that wait longer than ${keepDaysText(problem.days)} may lose their audio. If the bucket keeps audio for longer, set AUDIO_KEEP_DAYS to that number.`,
  };
}
