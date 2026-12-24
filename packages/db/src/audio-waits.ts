import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import {
  AUDIO_REMINDER_DAYS,
  audioKept,
  audioKeptFromSql,
  audioLimit,
  daysLeft,
  hasExpired,
  needsAudioSql,
  retryNeedsAudioSql,
  type AudioKept,
} from "./audio-limit.ts";
import { mayRunAiSql } from "./billing-wait-sql.ts";
import { db } from "./client.ts";
import { startJobQueue } from "./jobs.ts";
import { LOST_CLIP_MESSAGE } from "./recording.ts";
import { SESSION_AUDIO_EXPIRED, failRun } from "./run-failure.ts";
import { campaignReminders, processingRuns, sessionSegments, sessions } from "./schema.ts";
import { ROOM_RECORDING_GONE } from "./speakers.ts";
import { countUnsplitTracks } from "./tracks.ts";
import {
  clipAudioExpired,
  clipAudioExpiredSql,
  clipAudioNotFoundSql,
  hasUnpublishedText,
  lockRun,
  sessionAudioExpired,
} from "./transcription.ts";

// Sessions that wait for billing while their audio gets older than
// AUDIO_KEEP_DAYS. The worker looks once an hour (audio-sweep.ts).

// A run that has begun to wait for billing after its recording ended.
const parked = () =>
  and(
    isNotNull(processingRuns.billingWaitingSince),
    notInArray(processingRuns.status, ["recording", "done", "failed"]),
    notInArray(sessions.status, ["recording", "done", "failed"]),
  );

export interface AudioReminderSession {
  id: string;
  title: string | null;
  number: number;
  startedAt: Date;
  // The last day all of its audio is there ("2027-01-14").
  until: string;
}

// One message: the sessions of a campaign whose recordings were started from
// the same channel.
export interface AudioReminder {
  campaignId: string;
  channelId: string;
  // The campaign's, when it has a schedule: for the date in a session's name.
  timeZone: string | null;
  sessions: AudioReminderSession[];
}

// Takes along sessions due this soon after, so that a few evenings in one week
// don't give a message each.
const TAKE_ALONG_DAYS = 3;

// The reminders due now, oldest session first. Only for sessions without
// billing: one that is merely in line is on its way. An upload has no channel,
// so it gets none. No reminders with a limit too short for one.
export async function listAudioReminders(
  campaignId?: string,
  now = new Date(),
): Promise<AudioReminder[]> {
  const { days, problem } = audioLimit();
  if (days === null || problem) return [];
  const rows = await db
    .select({
      campaignId: sessions.campaignId,
      channelId: sql<string | null>`(select "told"."notification_channel_id"
        from ${processingRuns} "told"
        where "told"."session_id" = ${sessions.id} and "told"."kind" = 'recording'
        order by "told"."created_at" limit 1)`,
      timeZone: campaignReminders.timeZone,
      id: sessions.id,
      title: sessions.title,
      number: sql<number>`(select count(*)::int from "sessions" "earlier"
        where "earlier"."campaign_id" = ${sessions.campaignId}
          and ("earlier"."started_at", "earlier"."id") <= (${sessions.startedAt}, ${sessions.id}))`,
      startedAt: sessions.startedAt,
      from: audioKeptFromSql(),
    })
    .from(sessions)
    .innerJoin(processingRuns, eq(processingRuns.id, sessions.activeRunId))
    .leftJoin(campaignReminders, eq(campaignReminders.campaignId, sessions.campaignId))
    .where(
      and(
        parked(),
        isNull(sessions.audioRemindedAt),
        sql`not ${mayRunAiSql()}`,
        campaignId ? eq(sessions.campaignId, campaignId) : undefined,
      ),
    )
    .orderBy(asc(sessions.startedAt), asc(sessions.id));

  const groups = new Map<string, AudioReminder & { due: boolean }>();
  for (const { campaignId: campaign, channelId, timeZone, from, ...session } of rows) {
    if (!channelId || !from) continue;
    const left = daysLeft(from, days, now);
    if (left <= 0 || left > AUDIO_REMINDER_DAYS + TAKE_ALONG_DAYS) continue;
    const key = `${campaign} ${channelId}`;
    const group = groups.get(key) ?? {
      campaignId: campaign,
      channelId,
      timeZone,
      sessions: [],
      due: false,
    };
    groups.set(key, group);
    group.sessions.push({ ...session, until: audioKept(from, days, now)!.until! });
    if (left <= AUDIO_REMINDER_DAYS) group.due = true;
  }
  return [...groups.values()].filter(({ due }) => due).map(({ due: _, ...group }) => group);
}

// Call it only once Discord has the message.
export async function markAudioReminded(sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  await db
    .update(sessions)
    .set({ audioRemindedAt: new Date() })
    .where(inArray(sessions.id, sessionIds));
}

export interface ExpiredWait {
  sessionId: string;
  runId: string;
  // Everything Libby would still need, all of it older than the limit.
  audioObjectKeys: string[];
}

// Whether the session in scope has text of any clip, or a clip that hasn't
// reached the storage: then it isn't lost. The bot keeps the file of a clip whose
// upload failed and tries it again, unless the clip's error says it is lost.
const notLost = () => sql`exists (
  select 1 from ${sessionSegments} where ${sessionSegments.sessionId} = ${sessions.id}
    and (${sessionSegments.transcript} is not null
      or ${sessionSegments.audioStatus} = 'recording'
      or (${sessions.source} = 'discord' and ${sessionSegments.audioStatus} = 'failed'
        and ${sessionSegments.error} is distinct from ${LOST_CLIP_MESSAGE}))
)`;

// Sessions waiting for billing all of whose audio may have expired and of which
// Libby has no text. Storage has to say that it is gone (endExpiredWait).
export async function listExpiredWaits(now = new Date()): Promise<ExpiredWait[]> {
  const { days } = audioLimit();
  if (days === null) return [];
  const rows = await db
    .select({
      sessionId: sessions.id,
      runId: processingRuns.id,
      recording: sessions.recordingObjectKey,
      keys: sql<string[] | null>`(select array_agg(${sessionSegments.audioObjectKey})
        from ${sessionSegments}
        where ${sessionSegments.sessionId} = ${sessions.id} and ${needsAudioSql()})`,
      newest: sql`coalesce((select max(${sessionSegments.createdAt}) from ${sessionSegments}
        where ${sessionSegments.sessionId} = ${sessions.id} and ${needsAudioSql()}),
        ${audioKeptFromSql()})`.mapWith(sessionSegments.createdAt),
    })
    .from(sessions)
    .innerJoin(processingRuns, eq(processingRuns.id, sessions.activeRunId))
    .where(and(parked(), sql`not ${notLost()}`, sql`${audioKeptFromSql()} is not null`));
  return rows.flatMap(({ sessionId, runId, recording, keys, newest }) => {
    const audioObjectKeys = keys ?? (recording ? [recording] : []);
    return newest && hasExpired(newest as Date, days, now) && audioObjectKeys.length > 0
      ? [{ sessionId, runId, audioObjectKeys }]
      : [];
  });
}

// Ends a session's wait for billing once storage said that none of `lost`'s
// audio is there, so it no longer holds up later ones. It becomes a failed
// session, which uses no trial session and can be run again: the bucket is
// asked anew then. False when anything changed meanwhile.
export async function endExpiredWait(lost: ExpiredWait, bucket: string): Promise<boolean> {
  const { days } = audioLimit();
  if (days === null) return false;
  await startJobQueue();
  return db.transaction(async (tx) => {
    await lockRun(tx, lost.runId);
    const [still] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(processingRuns, eq(processingRuns.id, sessions.activeRunId))
      .where(
        and(
          eq(sessions.id, lost.sessionId),
          eq(processingRuns.id, lost.runId),
          parked(),
          sql`not ${notLost()}`,
          sql`not exists (select 1 from ${sessionSegments}
            where ${sessionSegments.sessionId} = ${sessions.id} and ${needsAudioSql()}
              and not (${inArray(sessionSegments.audioObjectKey, lost.audioObjectKeys)}))`,
        ),
      );
    if (!still) return false;
    await tx
      .update(sessionSegments)
      .set({
        transcriptionStatus: "failed",
        transcriptionJobId: null,
        error: clipAudioExpired(bucket, days),
        updatedAt: new Date(),
      })
      .where(and(eq(sessionSegments.sessionId, lost.sessionId), needsAudioSql()));
    return failRun(tx, lost.runId, sessionAudioExpired(bucket, days));
  });
}

export interface MissedAudio {
  // All the audio of a failed session that has no text yet, or all the clips
  // that a finished session misses.
  what: "session" | "clips";
  audioObjectKeys: string[];
}

// The audio a run would need, when storage said the last time that it has none
// of it, so that running the session again only helps if that has changed. Null
// when a run can do anything besides, such as publish text that an earlier one got.
// A finished session's clips count only once they expired: until then nobody knows
// why they are missing.
export async function getMissedAudio(sessionId: string): Promise<MissedAudio | null> {
  const [[session], clips, [lastRun], unsplitTracks] = await Promise.all([
    db
      .select({
        status: sessions.status,
        source: sessions.source,
        recording: sessions.recordingObjectKey,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId)),
    db
      .select({
        audioObjectKey: sessionSegments.audioObjectKey,
        transcribed: sql<boolean>`${sessionSegments.transcriptionStatus} is not distinct from 'completed'`,
        notFound: clipAudioNotFoundSql(),
        expired: clipAudioExpiredSql(),
      })
      .from(sessionSegments)
      .where(
        and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.audioStatus, "ready")),
      ),
    db
      .select({ error: processingRuns.error })
      .from(processingRuns)
      .where(eq(processingRuns.sessionId, sessionId))
      .orderBy(desc(processingRuns.createdAt))
      .limit(1),
    countUnsplitTracks(sessionId),
  ]);
  if (!session) return null;
  if (session.status === "failed" && session.source === "room" && clips.length === 0) {
    const gone =
      lastRun?.error === ROOM_RECORDING_GONE || lastRun?.error?.startsWith(SESSION_AUDIO_EXPIRED);
    return gone && session.recording
      ? { what: "session", audioObjectKeys: [session.recording] }
      : null;
  }
  const missed = clips.filter(({ transcribed }) => !transcribed);
  const audioObjectKeys = missed.map((clip) => clip.audioObjectKey);
  // A run also looks for players' tracks that never became clips.
  if (missed.length === 0 || unsplitTracks > 0) return null;
  if (session.status === "failed") {
    return missed.length === clips.length && missed.every(({ notFound }) => notFound)
      ? { what: "session", audioObjectKeys }
      : null;
  }
  if (session.status !== "done" || !missed.every(({ expired }) => expired)) return null;
  return !(await hasUnpublishedText(sessionId)) ? { what: "clips", audioObjectKeys } : null;
}

// Until when all the audio is there that a run of this session would need, also
// that of players' tracks it would look for again.
export async function getAudioKept(sessionId: string): Promise<AudioKept | null> {
  if (audioLimit().days === null) return null;
  const [session] = await db
    .select({ from: audioKeptFromSql(retryNeedsAudioSql()) })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return audioKept(session?.from ?? null);
}
