import { randomUUID } from "node:crypto";
import {
  getStorageOutage,
  listStorageOutagesToCheck,
  maxHoldText,
  recordStorageAnswer,
  recordStorageOutage,
  STORAGE_GAVE_UP_PREFIX,
  type StorageOperation,
} from "@rainbot/db";
import {
  getArtifactStorage,
  getAudioStorage,
  isStorageUnavailable,
  type ObjectStorage,
} from "@rainbot/storage";
import { isDatabaseAway } from "./database-outage.ts";
import { formatDuration, OUTAGE_MAX_HOLD_SECONDS } from "./outage.ts";

// The object storage can be away for hours. Work that needs it then waits
// (waiting_for is storage_unreachable) instead of spending its attempts:
//
// - A request storage can't answer now throws StorageUnavailableError. Whether
//   all of it is away is asked first (isAnswering): only then is there an
//   outage row, which the admin failures page shows. One object that never comes
//   holds its own session alone.
// - What a worker found itself (`away`) holds its other work before it tries.
//   What another worker found is asked about first: the trouble may be that
//   worker's own.
// - Every worker tries the storage again a few times a minute, and whichever
//   finds it answering ends the outage. Held jobs look again after a while, each
//   at its own moment, so they don't all start at once.
// - A worker that can't reach the storage while another can takes no more jobs
//   (watchStorage), so that they go to the other.
// - A session held longer than the limit of the other holds
//   (OUTAGE_MAX_HOLD_SECONDS) fails.

export const STORAGE_CHECK_MS = 15_000;
// A hold is short at first, since the storage may be back at once, or another
// worker may reach it, and grows with the time waited so far.
const MIN_HOLD_SECONDS = 20;
const MAX_HOLD_SECONDS = 300;

// Tells this worker's word on the storage from the others'.
const WORKER_ID = randomUUID();

interface Away {
  storage: ObjectStorage;
  bucket: string;
  operation: StorageOperation;
  error: string;
  // Another worker reaches it.
  onlyHere: boolean;
}

// What this worker can't reach now, by operation and bucket. Its own check takes
// it out again.
const away = new Map<string, Away>();
// Whom watchStorage tells.
let tellCutOff: ((cutOff: boolean) => void) | null = null;

export function isCutOff(): boolean {
  return [...away.values()].some(({ onlyHere }) => onlyHere);
}

export class StorageUnavailableError extends Error {
  // All of the storage is away, not only what this work asked for.
  readonly outage: boolean;

  constructor(message: string, outage: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageUnavailableError";
    this.outage = outage;
  }
}

// Reads or writes one object, which the error names: the failures page points
// at it there. `bucket` when it isn't the storage's own.
export async function useStorage<T>(
  storage: ObjectStorage,
  operation: StorageOperation,
  objectKey: string,
  work: () => Promise<T>,
  bucket = storage.bucket,
): Promise<T> {
  const here = away.get(awayKey(bucket, operation));
  if (here) throw new StorageUnavailableError(`${objectKey}: ${here.error}`, true);
  const known = await getStorageOutage(bucket, operation);
  if (known) {
    if (!(await storage.isAnswering(operation, bucket))) {
      await noteAway(storage, bucket, operation, known.error);
      throw new StorageUnavailableError(`${objectKey}: ${known.error}`, true);
    }
    await noteAnswer(bucket, operation);
  }
  try {
    return await work();
  } catch (error) {
    if (!isStorageUnavailable(error)) throw error;
    const message = describe(error);
    const outage = !(await storage.isAnswering(operation, bucket));
    if (outage) await noteAway(storage, bucket, operation, message);
    throw new StorageUnavailableError(`${objectKey}: ${message}`, outage, { cause: error });
  }
}

function awayKey(bucket: string, operation: StorageOperation): string {
  return `${operation} ${bucket}`;
}

async function noteAway(
  storage: ObjectStorage,
  bucket: string,
  operation: StorageOperation,
  error: string,
): Promise<void> {
  const key = awayKey(bucket, operation);
  const before = away.get(key);
  const found = await recordStorageOutage(bucket, operation, error, WORKER_ID);
  const onlyHere = found === "others-reach-it";
  away.set(key, { storage, bucket, operation, error, onlyHere });
  if (found === "began") {
    console.error(
      `[worker] Libby can't ${operation} the storage (bucket "${bucket}"); ` +
        `holding the work that needs it until it answers: ${error}`,
    );
  } else if (onlyHere && !before?.onlyHere) {
    console.error(
      `[worker] this worker can't ${operation} the storage (bucket "${bucket}"), though another ` +
        `can; leaving the work to the others until it can: ${error}`,
    );
    // At once: until the next check it would take more jobs, only to hold them.
    tellCutOff?.(true);
  }
}

async function noteAnswer(bucket: string, operation: StorageOperation): Promise<void> {
  if (away.get(awayKey(bucket, operation))?.onlyHere) {
    console.log(`[worker] this worker can ${operation} the storage (bucket "${bucket}") again`);
  }
  away.delete(awayKey(bucket, operation));
  // A worker that takes no jobs doesn't count for the others: with each cut off
  // from another part of the storage, nobody would work.
  if (isCutOff()) return;
  const startedAt = await recordStorageAnswer(bucket, operation, WORKER_ID);
  if (startedAt) {
    console.log(
      `[worker] Libby can ${operation} the storage (bucket "${bucket}") again after ` +
        `${formatDuration(Date.now() - startedAt.getTime())}; the work held for it goes on`,
    );
  }
}

// One line: the SDK's errors may say what happened only in their code or status.
function describe(error: unknown): string {
  const { name, code, message, $metadata } = error as Error & {
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = $metadata?.httpStatusCode;
  const what = [name, code, status && `status ${status}`].filter(Boolean).join(", ");
  return `${message || "no answer"} (${what})`.replace(/\s+/g, " ").slice(0, 500);
}

// `since`: when the work began to wait for the storage, if it did before.
export function storageHoldSeconds(since?: Date): number {
  const waited = since ? (Date.now() - since.getTime()) / 1000 : 0;
  const longest = Math.min(MAX_HOLD_SECONDS, Math.max(MIN_HOLD_SECONDS, waited));
  return Math.round(longest * (0.4 + 0.6 * Math.random()));
}

export function storageHeldTooLong(since: Date | undefined): boolean {
  return since !== undefined && Date.now() - since.getTime() >= OUTAGE_MAX_HOLD_SECONDS * 1000;
}

// The web app's session-failure.ts knows these words, and shows them.
export function storageGaveUpMessage(failure: StorageUnavailableError): string {
  return `${STORAGE_GAVE_UP_PREFIX}${maxHoldText()}, so she stopped trying. ${failure.message}`;
}

let checking = false;

// Never throws, and never runs beside itself: the next check tries again.
export async function checkStorageOutages(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    const toCheck = new Map(away);
    for (const { bucket, operation, error } of await listStorageOutagesToCheck()) {
      const audio = getAudioStorage();
      const storage = bucket === audio.bucket ? audio : getArtifactStorage();
      const key = awayKey(bucket, operation);
      if (!toCheck.has(key)) {
        toCheck.set(key, { storage, bucket, operation, error, onlyHere: false });
      }
    }
    await Promise.all(
      [...toCheck.values()].map(async ({ storage, bucket, operation, error }) => {
        if (await storage.isAnswering(operation, bucket)) await noteAnswer(bucket, operation);
        else await noteAway(storage, bucket, operation, error);
      }),
    );
  } catch (error) {
    if (await isDatabaseAway(error)) return;
    console.error("[worker] could not check whether the storage is back:", error);
  } finally {
    checking = false;
  }
}

// Checks the storage at once and then every STORAGE_CHECK_MS, and tells after
// each check, and as soon as a job finds it so, whether this worker is cut off
// from it while another isn't. Returns what ends the watch.
export function watchStorage(onChecked: (cutOff: boolean) => void): () => void {
  tellCutOff = onChecked;
  const check = async () => {
    await checkStorageOutages();
    tellCutOff?.(isCutOff());
  };
  void check();
  const timer = setInterval(() => void check(), STORAGE_CHECK_MS);
  timer.unref();
  return () => {
    tellCutOff = null;
    clearInterval(timer);
  };
}
