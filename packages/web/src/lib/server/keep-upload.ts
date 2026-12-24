// What happens once an upload's audio is stored: a note about it beside the
// audio, then its session. The answer to the person has to match what was
// saved, so it comes from here.
import {
  getUploadCampaignNames,
  getUploadedSessionState,
  listMadeSessions,
  storedUploadKeys,
  type StoredUpload,
} from "@rainbot/db";
import {
  discardAudio,
  isUploadNoted,
  listStoredUploads,
  noteStoredUpload,
  readStoredUpload,
  settleStoredUpload,
  type WaitingUpload,
} from "@rainbot/storage";
import { createHash, randomUUID } from "node:crypto";

export type UploadKind = StoredUpload["kind"];
const ID_PREFIX = { room: "room", tracks: "manual" } as const;

// The session an upload becomes. The browser names each upload, and sends the
// name again with another try, so that one upload becomes one session. The name
// counts only together with the campaign and the person, which the server knows
// itself: nobody can find or get in the way of somebody else's upload.
export function uploadedSessionId(
  kind: UploadKind,
  campaignId: string,
  userId: string,
  uploadId: string | null,
): string {
  const name = uploadId && /^[\w-]{16,64}$/.test(uploadId) ? uploadId : randomUUID();
  const hash = createHash("sha256").update(JSON.stringify([kind, campaignId, userId, name]));
  return `${ID_PREFIX[kind]}-${hash.digest("hex").slice(0, 22)}`;
}

// The same, except that an upload whose session was deleted starts anew: a
// deleted session never comes back. Throws while the database can't tell: under
// the old name the new upload would be taken for the deleted one.
export async function sessionIdToFill(
  ...[kind, campaignId, userId, uploadId]: Parameters<typeof uploadedSessionId>
): Promise<string> {
  const sessionId = uploadedSessionId(kind, campaignId, userId, uploadId);
  const state = await getUploadedSessionState(sessionId);
  return state === "deleted" ? uploadedSessionId(kind, campaignId, userId, null) : sessionId;
}

// Uploads this process is receiving, by session, with how many tries at each.
const arriving = new Map<string, number>();
export async function whileArriving<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  arriving.set(sessionId, (arriving.get(sessionId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = arriving.get(sessionId)! - 1;
    if (left) arriving.set(sessionId, left);
    else arriving.delete(sessionId);
  }
}

export type KeptUpload =
  // Its session is there.
  | "saved"
  // Its session follows: the worker makes it from the note.
  | "pending"
  // Nothing was saved.
  | "failed"
  // The database gave no answer, and no note could be left.
  | "unknown";

// Tries at the session before the answer is that it follows.
const TRY_AGAIN_MS = [500, 2_000];
// The person waits for the answer, and the database may not even refuse.
const PATIENCE_MS = 20_000;

export async function keepUpload(upload: StoredUpload): Promise<KeptUpload> {
  const { sessionId } = upload;
  const noted = await noteStoredUpload(upload).then(
    () => true,
    (error: unknown) => {
      console.error(`[ingest] could not note upload ${sessionId}:`, error);
      return false;
    },
  );
  let timer: NodeJS.Timeout | undefined;
  const patience = new Promise<"late">((resolve) => {
    timer = setTimeout(resolve, PATIENCE_MS, "late");
  });
  try {
    const result = await Promise.race([makeSession(upload), patience]);
    if (result === "late") {
      console.error(`[ingest] the database is slow to make session ${sessionId}`);
      return noted ? "pending" : "unknown";
    }
    // It was there when the upload began, so the worker goes on asking. Nothing is
    // deleted for it (settleStoredUpload).
    if (result === "no-campaign") {
      console.error(`[ingest] the campaign of upload ${sessionId} isn't in the database`);
      return noted ? "pending" : "failed";
    }
    return result === "deleted" ? "failed" : "saved";
  } catch (error) {
    console.error(`[ingest] could not make session ${sessionId}:`, error);
    if (noted) return "pending";
  } finally {
    clearTimeout(timer);
  }
  // Its commit may have come through with only the answer lost.
  try {
    if ((await getUploadedSessionState(sessionId)) === "saved") return "saved";
  } catch {
    return "unknown";
  }
  await discardAudio(storedUploadKeys(upload));
  return "failed";
}

async function makeSession(upload: StoredUpload) {
  for (const delay of TRY_AGAIN_MS) {
    try {
      return await settleStoredUpload(upload);
    } catch (error) {
      console.error(`[ingest] could not make session ${upload.sessionId}, trying again:`, error);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return settleStoredUpload(upload);
}

export type UploadState = "saved" | "deleted" | "pending" | "arriving" | "none";

// What became of an upload, for a page that lost the answer. Throws when that
// can't be told now.
export async function uploadState(sessionId: string): Promise<UploadState> {
  // Read first: once it is no longer arriving, the rest is settled.
  const stillArriving = arriving.has(sessionId);
  // The note before the session: it goes once the session is there.
  const [note] = await Promise.allSettled([isUploadNoted(sessionId)]);
  const [session] = await Promise.allSettled([getUploadedSessionState(sessionId)]);
  if (session.status === "fulfilled" && session.value) return session.value;
  if (stillArriving) return "arriving";
  if (note.status === "fulfilled" && note.value) return "pending";
  if (session.status === "rejected") throw session.reason;
  if (note.status === "rejected") throw note.reason;
  return "none";
}

// The worker makes the session within minutes of the database being back.
const STUCK_MS = 60 * 60 * 1000;
const LIST_PATIENCE_MS = 5_000;
// The page names the campaign of this many.
const NAMED = 50;

export interface StuckUpload extends WaitingUpload {
  // Null when its note can't be read, or the campaign is missing.
  campaign: { id: string; name: string } | null;
}

export interface StuckUploads {
  uploads: StuckUpload[];
  // Why storage didn't list them: then nobody knows whether any are waiting.
  // "refused": Libby may not list the bucket.
  error: { kind: "refused" | "slow" | "other"; said: string } | null;
}

// Stored uploads that still have no session after an hour, for the failures
// page. Never throws, and never holds the page up for long.
export async function listStuckUploads(now: Date): Promise<StuckUploads> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    const error = new ListTimeoutError(`no answer within ${LIST_PATIENCE_MS / 1000} seconds`);
    timer = setTimeout(reject, LIST_PATIENCE_MS, error);
  });
  try {
    return { uploads: await Promise.race([findStuckUploads(now), late]), error: null };
  } catch (error) {
    console.error("[ingest] could not look for uploads without a session:", error);
    return { uploads: [], error: { kind: listFailure(error), said: String(error) } };
  } finally {
    clearTimeout(timer);
  }
}

class ListTimeoutError extends Error {}

function listFailure(error: unknown): "refused" | "slow" | "other" {
  if (error instanceof ListTimeoutError) return "slow";
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return status === 401 || status === 403 ? "refused" : "other";
}

async function findStuckUploads(now: Date): Promise<StuckUpload[]> {
  const old = (await listStoredUploads()).filter(
    ({ since }) => now.getTime() - since.getTime() > STUCK_MS,
  );
  // A note storage won't delete outlives the wait.
  const made = await listMadeSessions(old.map(({ sessionId }) => sessionId)).catch(
    (error: unknown) => {
      console.error("[ingest] could not look for the sessions of waiting uploads:", error);
      return new Set<string>();
    },
  );
  const stuck = old.filter(({ sessionId }) => !made.has(sessionId));
  const campaignIds = await Promise.all(
    stuck.slice(0, NAMED).map(({ sessionId }) =>
      readStoredUpload(sessionId).then(
        ({ campaignId }) => campaignId,
        () => null,
      ),
    ),
  );
  const names = await getUploadCampaignNames(campaignIds.filter((id) => id !== null)).catch(
    (error: unknown) => {
      console.error("[ingest] could not name the campaigns of waiting uploads:", error);
      return new Map<string, string>();
    },
  );
  return stuck.map((upload, index) => {
    const id = campaignIds[index];
    const name = id && names.get(id);
    return { ...upload, campaign: id && name ? { id, name } : null };
  });
}

// The body went over BODY_SIZE_LIMIT, which has an answer of its own.
export function isTooLarge(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 413;
}
