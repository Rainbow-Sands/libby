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
  modifiedAt: vi.fn(async (_key: string) => new Date()),
  isGone: vi.fn(async (key: string) => !bucket.objects.has(key)),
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

const {
  isUploadNoted,
  listStoredUploads,
  noteStoredUpload,
  readStoredUpload,
  sweepStoredUploads,
  uploadObjectKey,
} = await import("./stored-uploads.ts");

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

const track = (n: number) => ({
  segmentId: `track-0${n}`,
  audioObjectKey: `sessions/room-1/a1/track-0${n}.ogg`,
  userId: "lyra",
  username: "Lyra",
});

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
      expect(db.createUploadedSession).toHaveBeenCalledExactlyOnceWith({
        ...stored,
        storedAt: expect.any(Date),
      });
      expect(await isUploadNoted("room-1")).toBe(false);
      expect([...bucket.objects.keys()]).toEqual([stored.recordingObjectKey]);
    },
  );

  // The note's own date is the bucket's: here the 14th, a day after.
  it.each([
    ["the time in the note", "2026-12-13T01:00:00.000Z", "2026-12-13T01:00:00.000Z"],
    ["the note's own date without one", undefined, "2026-12-14T01:00:00.000Z"],
    [
      "the note's own date when the web app's clock was ahead",
      "2027-01-20T01:00:00.000Z",
      "2026-12-14T01:00:00.000Z",
    ],
    ["the note's own date when the time can't be read", "soon", "2026-12-14T01:00:00.000Z"],
  ])("goes by %s for when the audio was stored", async (_what, storedAt, expected) => {
    bucket.objects.set("uploads/room-1.json", JSON.stringify({ ...upload(), storedAt }));
    storage.listObjects.mockResolvedValueOnce([
      { objectKey: "uploads/room-1.json", modifiedAt: new Date("2026-12-14T01:00:00.000Z") },
    ]);
    await sweepStoredUploads();
    const dated = { ...upload(), storedAt: new Date(expected) };
    expect(db.createUploadedSession).toHaveBeenCalledExactlyOnceWith(dated);
    expect(storage.modifiedAt).not.toHaveBeenCalled();
    // As the web app does, which reads one note without listing them.
    bucket.objects.set("uploads/room-1.json", JSON.stringify({ ...upload(), storedAt }));
    storage.modifiedAt.mockResolvedValueOnce(new Date("2026-12-14T01:00:00.000Z"));
    expect(await readStoredUpload("room-1")).toEqual(dated);
    expect(storage.modifiedAt).toHaveBeenCalledExactlyOnceWith("uploads/room-1.json");
  });

  it("notes when the audio was stored, unless that is known already", async () => {
    const noted = () => JSON.parse(bucket.objects.get("uploads/room-1.json")!).storedAt;
    const before = Date.now();
    await store();
    expect(Date.parse(noted())).toBeGreaterThanOrEqual(before);
    expect(Date.parse(noted())).toBeLessThanOrEqual(Date.now());
    const storedAt = new Date("2026-12-13T01:00:00.000Z");
    await noteStoredUpload({ ...upload(), storedAt });
    expect(noted()).toBe(storedAt.toISOString());
  });

  it.each(["duplicate", "deleted"] satisfies UploadSessionResult[])(
    "deletes the audio of a note that gets no session (%s), and says so",
    async (result) => {
      await store();
      db.createUploadedSession.mockResolvedValue(result);
      await sweepStoredUploads();
      expect(bucket.objects.size).toBe(0);
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(result));
    },
  );

  // Copying the bucket again brings back notes that were settled since.
  it("only clears up a note that comes back", async () => {
    const other = await store("room-2");
    const made = await store("room-1");
    await sweepStoredUploads();
    await noteStoredUpload(made);
    db.createUploadedSession.mockResolvedValue("exists");
    await sweepStoredUploads();
    const audio = [other.recordingObjectKey, made.recordingObjectKey];
    expect([...bucket.objects.keys()]).toEqual(audio);
    await noteStoredUpload(made);
    db.createUploadedSession.mockResolvedValue("deleted");
    await sweepStoredUploads();
    expect([...bucket.objects.keys()]).toEqual([other.recordingObjectKey]);
  });

  it("keeps the note and the audio while the campaign is missing", async () => {
    await store();
    db.createUploadedSession.mockResolvedValue("no-campaign");
    await sweepStoredUploads();
    // Nor when storage can't say whether it has the audio.
    storage.isGone.mockRejectedValueOnce(new Error("no answer"));
    await sweepStoredUploads();
    expect(bucket.objects.size).toBe(2);
    expect(storage.deleteObjects).not.toHaveBeenCalled();
    expect(db.listOrphanedAudioObjects).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledTimes(2);
    // The session is made once the campaign is back.
    db.createUploadedSession.mockResolvedValue("created");
    await sweepStoredUploads();
    expect([...bucket.objects.keys()]).toEqual(["sessions/room-1/a1/recording.m4a"]);
  });

  it("forgets the note of a missing campaign once storage has none of its audio", async () => {
    const { campaignId, userId, startedAt } = upload();
    await noteStoredUpload({
      version: 1,
      kind: "tracks",
      sessionId: "room-1",
      campaignId,
      userId,
      startedAt,
      tracks: [track(1), track(2)],
    });
    db.createUploadedSession.mockResolvedValue("no-campaign");
    bucket.objects.set(track(2).audioObjectKey, "audio");
    await sweepStoredUploads();
    expect(await isUploadNoted("room-1")).toBe(true);
    bucket.objects.delete(track(2).audioObjectKey);
    await sweepStoredUploads();
    expect(await isUploadNoted("room-1")).toBe(false);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("storage has none of its audio any more"),
    );
  });

  it("says when storage refuses to delete a note", async () => {
    await store();
    bucket.refuses = true;
    await sweepStoredUploads();
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      "[uploads] storage refused to delete the note of room-1",
    );
  });

  it("goes on past objects that are no notes, oldest upload first", async () => {
    storage.listObjects.mockResolvedValueOnce(
      ["%zz.json", "room-new.json", "", "readme.txt", "room-old.json"].map((name, index) => ({
        objectKey: `uploads/${name}`,
        modifiedAt: new Date(10 - index),
      })),
    );
    expect((await listStoredUploads()).map(({ sessionId }) => sessionId)).toEqual([
      "room-old",
      "room-new",
    ]);
  });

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
