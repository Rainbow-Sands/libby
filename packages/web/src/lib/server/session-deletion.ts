import { deleteSession } from "@rainbot/db";
import { getArtifactStorage, getAudioStorage } from "@rainbot/storage";

// Deletes the session's rows (taking it out of the world first when it is the
// newest session there), then its stored audio, artifacts and the avatars of
// pages it created. The rows go
// first, in one transaction, so a storage outage never leaves a session that
// points at missing objects; objects S3 fails to remove are only orphaned
// (private, unreferenced) and logged for cleanup.
export async function deleteSessionAndObjects(
  campaignId: string,
  sessionId: string,
  userId: string,
): Promise<{ rolledBack: boolean }> {
  const objects = await deleteSession(campaignId, sessionId, userId);

  const byBucket = new Map<string, string[]>();
  for (const { bucket, objectKey } of objects.artifactObjects) {
    byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), objectKey]);
  }
  const removals: Promise<string[]>[] = [];
  if (objects.audioObjectKeys.length > 0) {
    removals.push(getAudioStorage().deleteObjects(objects.audioObjectKeys));
  }
  for (const [bucket, keys] of byBucket) {
    removals.push(getArtifactStorage().deleteObjects(keys, bucket));
  }
  const results = await Promise.allSettled(removals);
  const left = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [String(result.reason)],
  );
  if (left.length > 0) {
    console.error(
      `Session ${sessionId} was deleted, but some of its stored objects were not removed:`,
      left,
    );
  }
  return { rolledBack: objects.rolledBack };
}
