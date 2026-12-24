import {
  deferOrphanedObjects,
  forgetOrphanedObjects,
  forgetUsedObjects,
  listOrphanedObjects,
  type OrphanedObject,
} from "@rainbot/db";
import { getArtifactStorage, getAudioStorage, type ObjectStorage } from "./object-storage.ts";

type Remover = Pick<ObjectStorage, "deleteObjects">;

export interface OrphanStores {
  audio: () => Remover;
  artifacts: () => Remover;
}

const defaultStores: OrphanStores = { audio: getAudioStorage, artifacts: getArtifactStorage };

// Removes the objects from storage, then forgets the ones that are gone.
// Returns the keys storage refused or could not be reached for; they stay in
// orphaned_objects, put off for a later sweep.
export async function removeOrphanedObjects(
  objects: readonly OrphanedObject[],
  stores: OrphanStores = defaultStores,
): Promise<string[]> {
  const groups = new Map<string, OrphanedObject[]>();
  for (const object of objects) {
    const group = `${object.kind}:${object.bucket ?? ""}`;
    groups.set(group, [...(groups.get(group) ?? []), object]);
  }
  const results = await Promise.all(
    [...groups.values()].map(async (group) => {
      const [{ kind, bucket }] = group as [OrphanedObject];
      const keys = group.map((object) => object.objectKey);
      try {
        const refused = new Set(
          kind === "audio"
            ? await stores.audio().deleteObjects(keys)
            : await stores.artifacts().deleteObjects(keys, bucket ?? undefined),
        );
        return {
          removed: group.filter((object) => !refused.has(object.objectKey)).map((o) => o.id),
          deferred: group.filter((object) => refused.has(object.objectKey)).map((o) => o.id),
          left: [...refused],
        };
      } catch (error) {
        console.error(`[storage] could not remove ${keys.length} orphaned objects:`, error);
        return { removed: [], deferred: group.map((object) => object.id), left: keys };
      }
    }),
  );
  await Promise.all([
    forgetOrphanedObjects(results.flatMap((result) => result.removed)),
    deferOrphanedObjects(results.flatMap((result) => result.deferred)),
  ]);
  return results.flatMap((result) => result.left);
}

// Removes every orphaned object that is due, oldest first, a batch at a
// time. Objects storage refuses are put off, so they drop out of the next
// batch and never hold up newer ones; the sweep ends when nothing due is left.
// One that a session uses by now is kept.
export async function sweepOrphanedObjects(
  stores: OrphanStores = defaultStores,
  batchSize = 1000,
): Promise<{ removed: number; left: number }> {
  let removed = 0;
  let left = 0;
  for (;;) {
    const batch = await listOrphanedObjects(batchSize);
    if (!batch.length) return { removed, left };
    const unused = await forgetUsedObjects(batch);
    const refused = await removeOrphanedObjects(unused, stores);
    removed += unused.length - refused.length;
    left += refused.length;
    if (batch.length < batchSize) return { removed, left };
  }
}
