// What a test's mocks of @rainbot/db and @rainbot/storage need for the holds
// of storage-outage.ts and database-outage.ts, with both in reach.
const { STORAGE_GAVE_UP_PREFIX, STORAGE_WAIT_REASON } = await import("../../../db/src/domain.ts");
export const storageDbMock = {
  ...(await import("../../../db/src/hold-limit.ts")),
  STORAGE_GAVE_UP_PREFIX,
  STORAGE_WAIT_REASON,
  describeMissingClipAudio: async (_session: string, _clip: string, bucket: string) =>
    `not in ${bucket}`,
  getStorageOutage: async () => null,
  recordStorageOutage: async () => "began",
  listStorageOutagesToCheck: async () => [],
  recordStorageAnswer: async () => null,
  onlyClipHeldForStorage: async () => true,
  getStorageHold: async () => null,
  endStorageHold: async () => undefined,
  getKeptAnswer: async () => null,
  keepAnswer: async () => undefined,
  ...(await import("../../../db/src/connection-errors.ts")),
  ...(await import("../../../db/src/stored-error.ts")),
  pingDatabase: async () => undefined,
  renewJobClaims: async () => undefined,
  putBackLapsedJob: async () => false,
  clearStoppedWork: async () => undefined,
  recordStoppedWork: async () => undefined,
};

// ObjectStorage's isMissing, with a bucket that is there.
export const isMissing = async (error: unknown) =>
  error instanceof Error && error.name === "NoSuchKey";

export const storageMock = await import("../../../storage/src/unavailable.ts");
