import { deleteSession } from "@rainbot/db";
import { removeOrphanedObjects } from "@rainbot/storage";

// Deletes the session's rows (taking it out of the world first when it is the
// newest session there), then its stored audio, artifacts and the avatars of
// pages it created. The rows go first, in one transaction that also lists the
// objects in orphaned_objects, so a storage outage or a crash never leaves a
// session pointing at missing objects: whatever isn't removed here stays
// listed, and the worker's sweep removes it later.
export async function deleteSessionAndObjects(
  campaignId: string,
  sessionId: string,
  userId: string,
  confirmedEditIds: readonly string[],
): Promise<{ rolledBack: boolean }> {
  const deleted = await deleteSession(campaignId, sessionId, userId, confirmedEditIds);
  try {
    const left = await removeOrphanedObjects(deleted.objects);
    if (left.length > 0) {
      console.warn(
        `Session ${sessionId} was deleted; ${left.length} of its stored objects are left for the worker's sweep.`,
      );
    }
  } catch (error) {
    console.error(
      `Session ${sessionId} was deleted; its stored objects are left for the worker's sweep:`,
      error,
    );
  }
  return { rolledBack: deleted.rolledBack };
}
