import { and, asc, inArray, isNull, lte, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { orphanedObjects, sessionSegments, sessionSpeakers, sessions } from "./schema.ts";

// A stored object whose rows were deleted, waiting to be removed from storage.
// A type rather than an interface, so raw query results can carry it.
export type OrphanedObject = {
  id: string;
  kind: "audio" | "artifact";
  // Null for the audio bucket.
  bucket: string | null;
  objectKey: string;
};

// The database's clock in UTC, which next_try_at holds.
const utcNow = sql`(now() at time zone 'UTC')`;

// The oldest objects due a try, at most limit of them. Objects storage
// refused wait (see deferOrphanedObjects), so they never hold up newer ones.
export async function listOrphanedObjects(limit = 1000): Promise<OrphanedObject[]> {
  return db
    .select({
      id: orphanedObjects.id,
      kind: orphanedObjects.kind,
      bucket: orphanedObjects.bucket,
      objectKey: orphanedObjects.objectKey,
    })
    .from(orphanedObjects)
    .where(lte(orphanedObjects.nextTryAt, utcNow))
    .orderBy(asc(orphanedObjects.createdAt))
    .limit(limit);
}

// Forgets objects that a session uses after all, and returns the others: a file may
// have been stored under the same name since it was listed. Looks at clips (one that
// was discarded uses nothing), recordings and the samples of voices. Every such key
// names its session, which finds the rows without reading everyone's.
export async function forgetUsedObjects(
  objects: readonly OrphanedObject[],
): Promise<OrphanedObject[]> {
  if (!objects.length) return [];
  const { kind, bucket, objectKey } = orphanedObjects;
  const used = await db
    .delete(orphanedObjects)
    .where(
      and(
        inArray(
          orphanedObjects.id,
          objects.map((object) => object.id),
        ),
        isNull(bucket),
        sql`case ${kind}
          when 'audio' then exists (
            select 1 from ${sessionSegments}
            where ${sessionSegments.sessionId} = split_part(${objectKey}, '/', 2)
              and ${sessionSegments.audioObjectKey} = ${objectKey}
              and ${sessionSegments.audioStatus} <> 'discarded'
          ) or exists (
            select 1 from ${sessions}
            where ${sessions.id} = split_part(${objectKey}, '/', 2)
              and ${sessions.recordingObjectKey} = ${objectKey}
          )
          else exists (
            select 1 from ${sessions}
            join ${sessionSpeakers} on ${sessionSpeakers.sessionId} = ${sessions.id}
            cross join jsonb_array_elements_text(${sessionSpeakers.samples}) as sample
            where ${sessions.id} = split_part(${objectKey}, '/', 4)
              and ${objectKey} = 'campaigns/' || ${sessions.campaignId} || '/sessions/'
                || ${sessions.id} || '/speakers/' || sample || '.ogg'
          )
        end`,
      ),
    )
    .returning({ id: orphanedObjects.id });
  const ids = new Set(used.map((object) => object.id));
  return objects.filter((object) => !ids.has(object.id));
}

// Forgets objects once storage has removed them.
export async function forgetOrphanedObjects(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  await db.delete(orphanedObjects).where(inArray(orphanedObjects.id, [...ids]));
}

// Puts off objects storage refused or couldn't be reached for: an hour after
// the first refusal, doubling each time up to a week.
export async function deferOrphanedObjects(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  await db
    .update(orphanedObjects)
    .set({
      attempts: sql`${orphanedObjects.attempts} + 1`,
      nextTryAt: sql`${utcNow} + least(interval '1 hour' * power(2, ${orphanedObjects.attempts}), interval '7 days')`,
    })
    .where(inArray(orphanedObjects.id, [...ids]));
}

// listOrphanedAudioObject for several.
export async function listOrphanedAudioObjects(
  objectKeys: readonly string[],
  tx: DatabaseTransaction | typeof db = db,
): Promise<void> {
  if (!objectKeys.length) return;
  await tx.execute(sql`
    insert into ${orphanedObjects} (kind, object_key)
    select 'audio', listed.object_key
    from jsonb_array_elements_text(${JSON.stringify(objectKeys)}::jsonb) as listed(object_key)
    where not exists (
      select 1 from ${orphanedObjects}
      where ${orphanedObjects.kind} = 'audio' and ${orphanedObjects.bucket} is null
        and ${orphanedObjects.objectKey} = listed.object_key
    )
  `);
}

// Lists an audio object for removal, once: a key already waiting is left as
// it is. Takes the caller's transaction when there is one.
export async function listOrphanedAudioObject(
  objectKey: string,
  tx: DatabaseTransaction | typeof db = db,
): Promise<void> {
  await listOrphanedAudioObjects([objectKey], tx);
}
