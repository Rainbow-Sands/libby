// `@rainbot/storage` as the upload routes use it, with an audio bucket in memory.
import type { StoredUpload, UploadSessionResult } from "@rainbot/db";
import type { WaitingUpload } from "@rainbot/storage";
import { vi } from "vitest";

export const uploadStorage = {
  // What each upload received, by object key.
  received: new Map<string, string>(),
  onChunk: null as (() => void) | null,
  uploadStream: vi.fn(),
  deleted: [] as string[],
  // Uploads with a note about them.
  noted: new Set<string>(),
  noteStoredUpload: vi.fn(),
  // Of the audio of an earlier try.
  isGone: vi.fn<(objectKey: string) => Promise<boolean>>(),
  isUploadNoted: vi.fn<(sessionId: string) => Promise<boolean>>(),
  listStoredUploads: vi.fn<() => Promise<WaitingUpload[]>>(),
  readStoredUpload: vi.fn<(sessionId: string, since?: Date) => Promise<StoredUpload>>(),
  settleStoredUpload:
    vi.fn<(upload: StoredUpload, options?: object) => Promise<UploadSessionResult>>(),
};

export function resetUploadStorage(): void {
  const storage = uploadStorage;
  storage.received.clear();
  storage.noted.clear();
  storage.onChunk = null;
  storage.deleted = [];
  storage.uploadStream
    .mockReset()
    .mockImplementation(async (key: string, body: AsyncIterable<Buffer>) => {
      let text = "";
      for await (const chunk of body) {
        text += chunk.toString();
        storage.onChunk?.();
      }
      storage.received.set(key, text);
    });
  storage.noteStoredUpload
    .mockReset()
    .mockImplementation(async ({ sessionId }: StoredUpload) => void storage.noted.add(sessionId));
  storage.isUploadNoted
    .mockReset()
    .mockImplementation(async (sessionId) => storage.noted.has(sessionId));
  storage.isGone.mockReset().mockResolvedValue(false);
  storage.settleStoredUpload.mockReset().mockImplementation(async ({ sessionId }) => {
    storage.noted.delete(sessionId);
    return "created";
  });
}

export const uploadStorageModule = {
  getAudioStorage: () => uploadStorage,
  uploadObjectKey: (sessionId: string, attempt: string, file: string) =>
    `sessions/${sessionId}/${attempt}/${file}`,
  discardAudio: async (keys: string[]) => void uploadStorage.deleted.push(...keys),
  noteStoredUpload: uploadStorage.noteStoredUpload,
  settleStoredUpload: uploadStorage.settleStoredUpload,
  listStoredUploads: uploadStorage.listStoredUploads,
  readStoredUpload: uploadStorage.readStoredUpload,
  isUploadNoted: uploadStorage.isUploadNoted,
};
