import { inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./client.ts";
import { campaigns, deletedSessions, sessionSegments, sessions } from "./schema.ts";
import { createRoomRecordingSession } from "./speakers.ts";
import { createTrackUploadSession } from "./tracks.ts";

// An upload whose audio is stored: all it takes to make its session. The web
// app leaves it as a note beside the audio before it writes to the database, so
// the worker can still make the session when the web app couldn't.
const date = z.iso.datetime().transform((value) => new Date(value));
const common = {
  version: z.literal(1),
  sessionId: z.string().min(1).max(30),
  campaignId: z.uuid(),
  // Who uploaded it.
  userId: z.string().min(1),
  startedAt: date,
  // When its audio was stored; its files may be up to a day older. Notes from before
  // this was kept have none. One that can't be read counts as none: it must not
  // keep the session from being made.
  storedAt: date.optional().catch(undefined),
};
export const storedUploadSchema = z.discriminatedUnion("kind", [
  z.object({
    ...common,
    kind: z.literal("room"),
    recordingObjectKey: z.string().min(1),
    expectedSpeakers: z.number().int().nullable(),
  }),
  z.object({
    ...common,
    kind: z.literal("tracks"),
    tracks: z
      .array(
        z.object({
          segmentId: z.string().min(1),
          audioObjectKey: z.string().min(1),
          userId: z.string().min(1),
          username: z.string(),
        }),
      )
      .min(1),
  }),
]);
export type StoredUpload = z.output<typeof storedUploadSchema>;

export function storedUploadKeys(upload: StoredUpload): string[] {
  return upload.kind === "room"
    ? [upload.recordingObjectKey]
    : upload.tracks.map((track) => track.audioObjectKey);
}

export type UploadSessionResult =
  | "created"
  // The session is there already, from this very upload.
  | "exists"
  // It is there from another try at the same upload, so these files are extra.
  | "duplicate"
  // It was made and then deleted.
  | "deleted"
  // Its campaign isn't in this database, which doesn't say that it is gone.
  | "no-campaign";

// Makes the session of a stored upload, once: safe to repeat, and for the web
// app and the worker to do at the same moment. Who uploaded it, and who speaks,
// was checked when it arrived and isn't again: they may have left the campaign
// while it waited, and that must not cost the session.
export async function createUploadedSession(upload: StoredUpload): Promise<UploadSessionResult> {
  const before = await whatStands(upload);
  if (before) return before;
  const { sessionId: id, campaignId, startedAt, storedAt } = upload;
  try {
    if (upload.kind === "room") {
      const { recordingObjectKey, expectedSpeakers } = upload;
      await createRoomRecordingSession({
        id,
        campaignId,
        startedAt,
        storedAt,
        recordingObjectKey,
        expectedSpeakers,
      });
    } else {
      await createTrackUploadSession({
        id,
        campaignId,
        startedAt,
        storedAt,
        tracks: upload.tracks,
      });
    }
    return "created";
  } catch (error) {
    // Someone else made it meanwhile, or the campaign went.
    const now = await whatStands(upload);
    if (now) return now;
    throw error;
  }
}

// Why there is no session to make, or null. One statement, so a session being
// deleted is seen either as there or as deleted. One that is neither was never
// made: deleteSession lists every session it deletes.
async function whatStands(
  upload: StoredUpload,
): Promise<Exclude<UploadSessionResult, "created"> | null> {
  const { sessionId, campaignId } = upload;
  const keys = JSON.stringify(storedUploadKeys(upload));
  const [row] = await db.execute<{
    exists: boolean;
    uses: boolean;
    deleted: boolean;
    campaign: boolean;
  }>(sql`
    with keys as (select value from jsonb_array_elements_text(${keys}::jsonb))
    select
      exists (select 1 from ${sessions} where ${sessions.id} = ${sessionId}) as "exists",
      exists (
        select 1 from ${sessions}
        where ${sessions.id} = ${sessionId}
          and ${sessions.recordingObjectKey} in (select value from keys)
      ) or exists (
        select 1 from ${sessionSegments}
        where ${sessionSegments.sessionId} = ${sessionId}
          and ${sessionSegments.audioObjectKey} in (select value from keys)
      ) as "uses",
      exists (select 1 from ${deletedSessions} where ${deletedSessions.id} = ${sessionId})
        as "deleted",
      exists (select 1 from ${campaigns} where ${campaigns.id} = ${campaignId}) as "campaign"
  `);
  if (!row) throw new Error("The database didn't answer about an upload");
  if (row.exists) return row.uses ? "exists" : "duplicate";
  if (row.deleted) return "deleted";
  return row.campaign ? null : "no-campaign";
}

// Whether an upload has become a session, for a page that lost the answer.
export async function getUploadedSessionState(
  sessionId: string,
): Promise<"saved" | "deleted" | null> {
  const [row] = await db.execute<{ exists: boolean; deleted: boolean }>(sql`
    select
      exists (select 1 from ${sessions} where ${sessions.id} = ${sessionId}) as "exists",
      exists (select 1 from ${deletedSessions} where ${deletedSessions.id} = ${sessionId})
        as "deleted"
  `);
  if (row?.exists) return "saved";
  return row?.deleted ? "deleted" : null;
}

// Those of these sessions that were made, also if they were deleted since.
export async function listMadeSessions(sessionIds: readonly string[]): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const ids = [...sessionIds];
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(inArray(sessions.id, ids))
    .union(
      db
        .select({ id: deletedSessions.id })
        .from(deletedSessions)
        .where(inArray(deletedSessions.id, ids)),
    );
  return new Set(rows.map(({ id }) => id));
}

// The names of the campaigns that uploads wait to join, by id.
export async function getUploadCampaignNames(
  campaignIds: readonly string[],
): Promise<Map<string, string>> {
  if (campaignIds.length === 0) return new Map();
  const rows = await db
    .select({ id: campaigns.id, name: campaigns.name })
    .from(campaigns)
    .where(inArray(campaigns.id, [...campaignIds]));
  return new Map(rows.map(({ id, name }) => [id, name]));
}
