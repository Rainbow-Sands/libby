// What a test's mocks of @rainbot/db and @rainbot/storage need for the holds
// of storage-outage.ts, with the storage in reach.
export const storageDbMock = {
  ...(await import("../../../db/src/hold-limit.ts")),
  STORAGE_WAIT_REASON: "storage_unreachable",
  getStorageOutage: async () => null,
  recordStorageOutage: async () => "began",
  listStorageOutagesToCheck: async () => [],
  recordStorageAnswer: async () => null,
  onlyClipHeldForStorage: async () => true,
  getStorageHold: async () => null,
  endStorageHold: async () => undefined,
  hasUnsplitTracks: async () => false,
  getKeptAnswer: async () => null,
  keepAnswer: async () => undefined,
};

export const storageMock = await import("../../../storage/src/unavailable.ts");
