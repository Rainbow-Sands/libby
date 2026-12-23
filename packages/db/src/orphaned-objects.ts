import { asc, inArray, lte, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { orphanedObjects } from "./schema.ts";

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
