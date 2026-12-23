// What a test's mocks of @rainbot/db and @rainbot/storage need for the holds
// of storage-outage.ts, with the storage in reach.
const { STORAGE_GAVE_UP_PREFIX, STORAGE_WAIT_REASON } = await import("../../../db/src/domain.ts");
export const storageDbMock = {
  ...(await import("../../../db/src/hold-limit.ts")),
  STORAGE_GAVE_UP_PREFIX,
  STORAGE_WAIT_REASON,
  getStorageOutage: async () => null,
  recordStorageOutage: async () => "began",
  listStorageOutagesToCheck: async () => [],
  recordStorageAnswer: async () => null,
  onlyClipHeldForStorage: async () => true,
  getStorageHold: async () => null,
  endStorageHold: async () => undefined,
  getKeptAnswer: async () => null,
  keepAnswer: async () => undefined,
};

export const storageMock = await import("../../../storage/src/unavailable.ts");
