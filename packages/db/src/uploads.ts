import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./client.ts";
import {
  campaignMembers,
  campaigns,
  deletedSessions,
  sessionSegments,
  sessions,
} from "./schema.ts";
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
  | "no-campaign"
  // Whoever uploaded it has left the campaign since.
  | "not-a-member";

// Makes the session of a stored upload, once: safe to repeat, and for the web
// app and the worker to do at the same moment. `recheck` asks again whether the
// person may still add sessions, for an upload that has waited.
export async function createUploadedSession(
  upload: StoredUpload,
  { recheck = false }: { recheck?: boolean } = {},
): Promise<UploadSessionResult> {
  const before = await whatStands(upload, recheck);
  if (before) return before;
  const { sessionId: id, campaignId, startedAt } = upload;
  try {
    if (upload.kind === "room") {
      const { recordingObjectKey, expectedSpeakers } = upload;
      await createRoomRecordingSession({
        id,
        campaignId,
        startedAt,
        recordingObjectKey,
        expectedSpeakers,
      });
    } else {
      await createTrackUploadSession({ id, campaignId, startedAt, tracks: upload.tracks });
    }
    return "created";
  } catch (error) {
    // Someone else made it meanwhile, or the campaign went.
    const now = await whatStands(upload, recheck);
    if (now) return now;
    throw error;
  }
}

// Why there is no session to make, or null. One statement, so a session being
// deleted is seen either as there or as deleted. One that is neither was never
// made: deleteSession lists every session it deletes.
async function whatStands(
  upload: StoredUpload,
  recheck: boolean,
): Promise<Exclude<UploadSessionResult, "created"> | null> {
  const { sessionId, campaignId, userId } = upload;
  const keys = JSON.stringify(storedUploadKeys(upload));
  const [row] = await db.execute<{
    exists: boolean;
    uses: boolean;
    deleted: boolean;
    campaign: boolean;
    member: boolean;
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
      exists (select 1 from ${campaigns} where ${campaigns.id} = ${campaignId}) as "campaign",
      exists (
        select 1 from ${campaignMembers}
        where ${campaignMembers.campaignId} = ${campaignId}
          and ${campaignMembers.userId} = ${userId}
      ) as "member"
  `);
  if (!row) throw new Error("The database didn't answer about an upload");
  if (row.exists) return row.uses ? "exists" : "duplicate";
  if (row.deleted) return "deleted";
  if (!row.campaign) return "no-campaign";
  return recheck && !row.member ? "not-a-member" : null;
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
