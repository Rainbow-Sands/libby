import {
  createUploadedSession,
  listOrphanedAudioObjects,
  storedUploadKeys,
  storedUploadSchema,
  type StoredUpload,
  type UploadSessionResult,
} from "@rainbot/db";
import { getAudioStorage } from "./object-storage.ts";

// Notes about uploads whose audio is stored and whose session isn't made yet,
// kept beside the audio: the database may be what is away. The web app writes
// one after the last file of an upload, makes the session, and deletes the note;
// the worker does the rest for those left over (sweepStoredUploads).

const PREFIX = "uploads/";
const noteKey = (sessionId: string) => `${PREFIX}${encodeURIComponent(sessionId)}.json`;

// Where one try at an upload stores a file. Each try has keys of its own, so one
// that fails late never deletes or replaces what another try saved.
export function uploadObjectKey(sessionId: string, attempt: string, file: string): string {
  return `sessions/${[sessionId, attempt, file].map(encodeURIComponent).join("/")}`;
}

// Says when, since the session may be made much later and its audio is kept only
// for so long. Storage's own date is new again once the bucket was copied.
export async function noteStoredUpload(upload: StoredUpload): Promise<void> {
  const note: StoredUpload = { storedAt: new Date(), ...upload };
  const body = new TextEncoder().encode(JSON.stringify(note));
  await getAudioStorage().uploadBytes(noteKey(upload.sessionId), body, "application/json");
}

export async function isUploadNoted(sessionId: string): Promise<boolean> {
  const storage = getAudioStorage();
  try {
    await storage.downloadText(noteKey(sessionId));
    return true;
  } catch (error) {
    if (await storage.isMissing(error)) return false;
    throw error;
  }
}

// Makes the session of a stored upload, or finds out why there is none to make,
// and clears up: the note, and the files when nothing will ever use them. Throws
// while the session can't be made yet, and then leaves both. It leaves both for
// "no-campaign" too: Libby never deletes a campaign, so the database is more
// likely the wrong one, or an old backup.
export async function settleStoredUpload(upload: StoredUpload): Promise<UploadSessionResult> {
  const result = await createUploadedSession(upload);
  if (result === "no-campaign") return result;
  if (result === "duplicate" || result === "deleted") {
    await discardAudio(storedUploadKeys(upload));
  }
  await deleteNote(upload.sessionId);
  return result;
}

// Never rejects: the worker finds a note that is left, and then only that all is
// done.
async function deleteNote(sessionId: string): Promise<void> {
  try {
    const refused = await getAudioStorage().deleteObjects([noteKey(sessionId)]);
    if (refused.length === 0) return;
    console.error(`[uploads] storage refused to delete the note of ${sessionId}`);
  } catch (error) {
    console.error(`[uploads] could not delete the note of ${sessionId}:`, error);
  }
}

// Deletes audio no session uses, now or, when storage refuses, in a later sweep
// of orphaned objects. Never rejects: audio left behind does no harm.
export async function discardAudio(objectKeys: readonly string[]): Promise<void> {
  if (!objectKeys.length) return;
  let left: readonly string[] = objectKeys;
  try {
    left = await getAudioStorage().deleteObjects(objectKeys);
  } catch (error) {
    console.error("[uploads] could not delete unused audio:", error);
  }
  await listOrphanedAudioObjects(left).catch((error: unknown) =>
    console.error("[uploads] could not list unused audio for removal:", error),
  );
}

export interface WaitingUpload {
  sessionId: string;
  since: Date;
}

// Uploads that wait for their session, oldest first. Passes over objects that
// are no notes of Libby's.
export async function listStoredUploads(): Promise<WaitingUpload[]> {
  const notes = await getAudioStorage().listObjects(PREFIX);
  return notes
    .flatMap(({ objectKey, modifiedAt }) => {
      const sessionId = notedSession(objectKey);
      return sessionId ? [{ sessionId, since: modifiedAt }] : [];
    })
    .toSorted((a, b) => a.since.getTime() - b.since.getTime());
}

function notedSession(objectKey: string): string | null {
  if (!objectKey.endsWith(".json")) return null;
  try {
    return decodeURIComponent(objectKey.slice(PREFIX.length, -".json".length));
  } catch {
    return null;
  }
}

// The upload a note is about. Its `storedAt` is the note's own date in storage
// (`since`, asked for unless given) if that is earlier, or the only one: a copied
// note is newer than its audio, and the web app's clock may have been ahead. Throws
// when the note is gone or can't be read.
export async function readStoredUpload(
  sessionId: string,
  since?: Date,
): Promise<StoredUpload & { storedAt: Date }> {
  const storage = getAudioStorage();
  const note = await storage.downloadText(noteKey(sessionId));
  const upload = storedUploadSchema.parse(JSON.parse(note));
  const noted = since ?? (await storage.modifiedAt(noteKey(sessionId)));
  const { storedAt = noted } = upload;
  return { ...upload, storedAt: storedAt < noted ? storedAt : noted };
}

// Makes the sessions of uploads the web app stored and couldn't finish. One that
// fails is left for the next sweep and holds up no other.
export async function sweepStoredUploads(): Promise<void> {
  for (const { sessionId, since } of await listStoredUploads()) {
    try {
      const upload = await readStoredUpload(sessionId, since);
      const result = await settleStoredUpload(upload);
      const { campaignId, userId } = upload;
      if (result === "created") {
        console.log(`[uploads] made session ${sessionId}, uploaded at ${since.toISOString()}`);
      } else if (result === "no-campaign") {
        await keepWithoutCampaign(upload, since);
      } else if (result !== "exists") {
        console.warn(
          `[uploads] deleted the audio of upload ${sessionId} by ${userId} to campaign ${campaignId}: ${result}`,
        );
      }
    } catch (error) {
      // The web app settled it first.
      if (await getAudioStorage().isMissing(error)) continue;
      console.error(
        `[uploads] upload ${sessionId}, waiting since ${since.toISOString()}, still has no session:`,
        error,
      );
    }
  }
}

// The upload waits for its campaign to be back in the database, for as long as
// storage has any of its audio.
async function keepWithoutCampaign(upload: StoredUpload, since: Date): Promise<void> {
  const { sessionId, campaignId, userId } = upload;
  const what = `upload ${sessionId} by ${userId}, waiting since ${since.toISOString()}`;
  for (const key of storedUploadKeys(upload)) {
    if (await getAudioStorage().isGone(key)) continue;
    console.error(
      `[uploads] ${what}, still has no session: campaign ${campaignId} isn't in the database. Its audio is kept`,
    );
    return;
  }
  console.warn(
    `[uploads] forgot ${what}: campaign ${campaignId} isn't in the database, and storage has none of its audio any more`,
  );
  await deleteNote(sessionId);
}
