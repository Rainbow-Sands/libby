import { asc, inArray } from "drizzle-orm";
import { db } from "./client.ts";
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

// The oldest objects still waiting, at most limit of them.
export async function listOrphanedObjects(limit = 1000): Promise<OrphanedObject[]> {
  return db
    .select({
      id: orphanedObjects.id,
      kind: orphanedObjects.kind,
      bucket: orphanedObjects.bucket,
      objectKey: orphanedObjects.objectKey,
    })
    .from(orphanedObjects)
    .orderBy(asc(orphanedObjects.createdAt))
    .limit(limit);
}

// Forgets objects once storage has removed them.
export async function forgetOrphanedObjects(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  await db.delete(orphanedObjects).where(inArray(orphanedObjects.id, [...ids]));
}
