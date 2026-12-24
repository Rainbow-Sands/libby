import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredUpload, UploadSessionResult } from "@rainbot/db";

// Notes of stored uploads: what the web app leaves in the audio bucket when it
// can't make the session, and what the worker does with them.

const db = vi.hoisted(() => ({
  createUploadedSession: vi.fn(async (_upload: unknown, _options: unknown) => "created" as string),
  listOrphanedAudioObjects: vi.fn(async (_keys: readonly string[]) => {}),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  ...db,
}));

const bucket = vi.hoisted(() => ({ objects: new Map<string, string>(), refuses: false }));
const missing = Object.assign(new Error("no such key"), { name: "NoSuchKey" });
const storage = {
  uploadBytes: vi.fn(async (key: string, body: Uint8Array) => {
    bucket.objects.set(key, new TextDecoder().decode(body));
  }),
  downloadText: vi.fn(async (key: string) => {
    const text = bucket.objects.get(key);
    if (text === undefined) throw missing;
    return text;
  }),
  isMissing: async (error: unknown) => error === missing,
  deleteObjects: vi.fn(async (keys: readonly string[]) => {
    if (bucket.refuses) return [...keys];
    for (const key of keys) bucket.objects.delete(key);
    return [];
  }),
  listObjects: vi.fn(async (prefix: string) =>
    [...bucket.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((objectKey) => ({ objectKey, modifiedAt: new Date(0) })),
  ),
};
vi.mock("./object-storage.ts", () => ({ getAudioStorage: () => storage }));

const { isUploadNoted, listStoredUploads, noteStoredUpload, sweepStoredUploads, uploadObjectKey } =
  await import("./stored-uploads.ts");

function upload(sessionId = "room-1"): StoredUpload {
  return {
    version: 1,
    kind: "room",
    sessionId,
    campaignId: "11111111-1111-4111-8111-111111111111",
    userId: "lyra",
    startedAt: new Date("2026-12-12T20:00:00.000Z"),
    recordingObjectKey: uploadObjectKey(sessionId, "a1", "recording.m4a"),
    expectedSpeakers: null,
  };
}
async function store(sessionId?: string) {
  const stored = upload(sessionId) as StoredUpload & { kind: "room" };
  bucket.objects.set(stored.recordingObjectKey, "audio");
  await noteStoredUpload(stored);
  return stored;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const level of ["error", "warn", "log"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
  bucket.objects.clear();
  bucket.refuses = false;
  db.createUploadedSession.mockReset().mockResolvedValue("created");
});

describe("sweepStoredUploads", () => {
  it.each(["created", "exists"] satisfies UploadSessionResult[])(
    "forgets a note once its session is there (%s), and keeps the audio",
    async (result) => {
      const stored = await store();
      expect(await isUploadNoted("room-1")).toBe(true);
      db.createUploadedSession.mockResolvedValue(result);
      await sweepStoredUploads();
      // The person may have left since, so that is asked again.
      expect(db.createUploadedSession).toHaveBeenCalledExactlyOnceWith(stored, { recheck: true });
      expect(await isUploadNoted("room-1")).toBe(false);
      expect([...bucket.objects.keys()]).toEqual([stored.recordingObjectKey]);
    },
  );

  it.each(["duplicate", "deleted", "no-campaign", "not-a-member"] satisfies UploadSessionResult[])(
    "deletes the audio of a note that gets no session (%s), and says so",
    async (result) => {
      await store();
      db.createUploadedSession.mockResolvedValue(result);
      await sweepStoredUploads();
      expect(bucket.objects.size).toBe(0);
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(result));
    },
  );

  it("lists audio that storage won't delete, for a later sweep", async () => {
    const stored = await store();
    db.createUploadedSession.mockResolvedValue("deleted");
    bucket.refuses = true;
    await sweepStoredUploads();
    expect(db.listOrphanedAudioObjects).toHaveBeenCalledExactlyOnceWith([
      stored.recordingObjectKey,
    ]);
  });

  it("keeps a note while the database is away, and one it can't read, and goes on with others", async () => {
    await store("room-1");
    bucket.objects.set("uploads/room-2.json", "{");
    bucket.objects.set("uploads/room-3.json", JSON.stringify({ ...upload("room-3"), version: 2 }));
    await store("room-4");
    db.createUploadedSession.mockRejectedValueOnce(new Error("database down"));
    await sweepStoredUploads();
    expect((await listStoredUploads()).map(({ sessionId }) => sessionId)).toEqual([
      "room-1",
      "room-2",
      "room-3",
    ]);
    expect(console.error).toHaveBeenCalledTimes(3);
    expect(storage.deleteObjects).toHaveBeenCalledExactlyOnceWith(["uploads/room-4.json"]);
  });

  it("passes over a note the web app settled meanwhile", async () => {
    storage.listObjects.mockResolvedValueOnce([
      { objectKey: "uploads/room-1.json", modifiedAt: new Date(0) },
    ]);
    await sweepStoredUploads();
    expect(console.error).not.toHaveBeenCalled();
  });
});

it("gives each try at an upload keys of its own", () => {
  expect(uploadObjectKey("room-1", "a1", "recording.m4a")).toBe("sessions/room-1/a1/recording.m4a");
  expect(uploadObjectKey("room-1", "a2", "recording.m4a")).not.toBe(
    uploadObjectKey("room-1", "a1", "recording.m4a"),
  );
});
