import type { StoredUpload } from "@rainbot/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetUploadStorage, uploadStorage as storage } from "../../test/upload-storage.ts";

// The answer to an upload matches what was saved, whatever fails and when.

const db = vi.hoisted(() => ({
  getUploadedSessionState: vi.fn(async (_id: string): Promise<string | null> => null),
  listMadeSessions: vi.fn(async (_ids: string[]) => new Set<string>()),
  getUploadCampaignNames: vi.fn(async (_ids: string[]) => new Map([["c1", "The Drowned Index"]])),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  ...db,
}));
vi.mock(
  "@rainbot/storage",
  async () => (await import("../../test/upload-storage.ts")).uploadStorageModule,
);

const {
  keepUpload,
  listStuckUploads,
  sessionIdToFill,
  uploadedSessionId,
  uploadState,
  whatBecameOf,
  whileArriving,
} = await import("./keep-upload.ts");

const NAME = "0123456789abcdef0123456789abcdef";
const upload: StoredUpload = {
  version: 1,
  kind: "room",
  sessionId: "room-1",
  campaignId: "c1",
  userId: "lyra",
  startedAt: new Date(0),
  recordingObjectKey: "sessions/room-1/a1/recording.m4a",
  expectedSpeakers: null,
};
const { recordingObjectKey: _key, expectedSpeakers: _speakers, ...sent } = upload;
const tracks = (attempt: string): StoredUpload => ({
  ...sent,
  kind: "tracks",
  tracks: ["track-01", "track-02"].map((segmentId) => ({
    segmentId,
    audioObjectKey: `sessions/room-1/${attempt}/${segmentId}.flac`,
    userId: "pip",
    username: "Pip",
  })),
});
const down = () => Promise.reject(new Error("database down"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  resetUploadStorage();
  db.getUploadedSessionState.mockReset().mockResolvedValue(null);
});
afterEach(() => vi.useRealTimers());

async function keep(one = upload) {
  const kept = keepUpload(one);
  await vi.advanceTimersByTimeAsync(30_000);
  return kept;
}

describe("keepUpload", () => {
  it("notes the upload before it makes the session", async () => {
    storage.settleStoredUpload.mockImplementationOnce(async () => {
      expect(storage.noted.has("room-1")).toBe(true);
      return "created";
    });
    expect(await keep()).toBe("saved");
  });

  it.each(["exists", "duplicate"] as const)(
    "is saved when the session is there (%s)",
    async (r) => {
      storage.settleStoredUpload.mockResolvedValueOnce(r);
      expect(await keep()).toBe("saved");
    },
  );

  it("tries again when the database fails for a moment", async () => {
    storage.settleStoredUpload.mockImplementationOnce(down).mockImplementationOnce(down);
    expect(await keep()).toBe("saved");
    expect(storage.settleStoredUpload).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["is away", down],
    ["never answers", () => new Promise<never>(() => {})],
  ])("leaves the session to the worker when the database %s", async (_how, settle) => {
    storage.settleStoredUpload.mockImplementation(settle);
    expect(await keep()).toBe("pending");
    expect(storage.noted.has("room-1")).toBe(true);
    expect(storage.deleted).toEqual([]);
  });

  it("deletes nothing when the campaign is missing from the database", async () => {
    storage.settleStoredUpload.mockResolvedValue("no-campaign");
    expect(await keep()).toBe("pending");
    storage.noteStoredUpload.mockRejectedValue(new Error("storage down"));
    expect(await keep()).toBe("failed");
    expect(storage.deleted).toEqual([]);
  });

  describe("while an earlier try waits for its session", () => {
    const earlier = {
      ...upload,
      recordingObjectKey: "sessions/room-1/a0/recording.m4a",
      // The days its audio is kept count from there, not from this try.
      storedAt: new Date("2026-12-13T01:00:00.000Z"),
    };
    beforeEach(() => {
      storage.noted.add("room-1");
      storage.readStoredUpload.mockResolvedValue(earlier);
    });

    it.each([
      ["saved", async () => "created" as const],
      ["pending", down],
      ["failed", async () => "deleted" as const],
    ])("relies on that one, and keeps no audio of its own (%s)", async (kept, settle) => {
      storage.settleStoredUpload.mockImplementation(settle);
      expect(await keep()).toBe(kept);
      expect(storage.settleStoredUpload).toHaveBeenCalledWith(earlier);
      expect(storage.settleStoredUpload).not.toHaveBeenCalledWith(upload);
      // Nor does its note become newer than the upload.
      expect(storage.noteStoredUpload).not.toHaveBeenCalled();
      expect(storage.deleted).toEqual(["sessions/room-1/a1/recording.m4a"]);
    });

    // Were the web app to stop in between, one of them has to be left.
    it("deletes its own audio only once that one is settled", async () => {
      storage.settleStoredUpload.mockImplementation(async () => {
        expect(storage.deleted).toEqual([]);
        return "created";
      });
      expect(await keep()).toBe("saved");
      expect(storage.deleted).toEqual(["sessions/room-1/a1/recording.m4a"]);
    });

    it("relies on itself when one of that one's tracks is gone", async () => {
      storage.readStoredUpload.mockResolvedValue(tracks("a0"));
      storage.isGone.mockImplementation(async (key) => key.endsWith("a0/track-02.flac"));
      expect(await keep(tracks("a1"))).toBe("saved");
      expect(storage.noteStoredUpload).toHaveBeenCalledWith(tracks("a1"));
      expect(storage.settleStoredUpload).toHaveBeenCalledWith(tracks("a1"));
      expect(storage.settleStoredUpload).not.toHaveBeenCalledWith(tracks("a0"));
      expect(storage.deleted).toEqual([]);
    });

    it.each([
      ["its audio is gone", () => storage.isGone.mockResolvedValue(true)],
      ["storage can't say so", () => storage.isGone.mockRejectedValue(new Error("no"))],
      ["its note can't be read", () => storage.readStoredUpload.mockRejectedValue(new Error("no"))],
    ])("relies on itself when %s", async (_what, fail) => {
      fail();
      storage.settleStoredUpload.mockImplementation(down);
      expect(await keep()).toBe("pending");
      expect(storage.noteStoredUpload).toHaveBeenCalledWith(upload);
      expect(storage.deleted).toEqual([]);
    });
  });

  describe("without a note", () => {
    beforeEach(() => void storage.noteStoredUpload.mockRejectedValue(new Error("storage down")));

    it("is saved all the same when the session is made", async () => {
      expect(await keep()).toBe("saved");
    });

    it("keeps nothing when the session can't be made", async () => {
      storage.settleStoredUpload.mockImplementation(down);
      expect(await keep()).toBe("failed");
      expect(storage.deleted).toEqual(["sessions/room-1/a1/recording.m4a"]);
    });

    it("is saved when only the answer to the commit was lost", async () => {
      storage.settleStoredUpload.mockImplementation(down);
      db.getUploadedSessionState.mockResolvedValue("saved");
      expect(await keep()).toBe("saved");
      expect(storage.deleted).toEqual([]);
    });

    it.each([
      ["is away", down],
      ["never answers", () => new Promise<never>(() => {})],
    ])("claims nothing, and deletes nothing, while the database %s", async (_how, settle) => {
      storage.settleStoredUpload.mockImplementation(settle);
      db.getUploadedSessionState.mockImplementation(down);
      expect(await keep()).toBe("unknown");
      expect(storage.deleted).toEqual([]);
    });
  });
});

describe("the session of an upload", () => {
  it("is the same for the same upload of the same person to the same campaign", () => {
    const id = uploadedSessionId("room", "c1", "lyra", NAME);
    expect(id).toMatch(/^room-[0-9a-f]{22}$/);
    expect(uploadedSessionId("room", "c1", "lyra", NAME)).toBe(id);
    expect(uploadedSessionId("tracks", "c1", "lyra", NAME)).toMatch(/^manual-[0-9a-f]{22}$/);
    const others = [
      uploadedSessionId("room", "c2", "lyra", NAME),
      uploadedSessionId("room", "c1", "pip", NAME),
      uploadedSessionId("room", "c1", "lyra", NAME.replace("0", "1")),
      // Without a usable name each upload is its own.
      uploadedSessionId("room", "c1", "lyra", null),
      uploadedSessionId("room", "c1", "lyra", "../x"),
      uploadedSessionId("room", "c1", "lyra", "../x"),
    ];
    expect(new Set([id, ...others]).size).toBe(7);
  });

  it("is a new one when the first was deleted", async () => {
    const id = uploadedSessionId("room", "c1", "lyra", NAME);
    expect(await sessionIdToFill("room", "c1", "lyra", NAME)).toBe(id);
    const deleted = new Set([id]);
    db.getUploadedSessionState.mockImplementation(async (which) =>
      deleted.has(which) ? "deleted" : null,
    );
    const second = await sessionIdToFill("room", "c1", "lyra", NAME);
    expect(second).not.toBe(id);
    // The same one for another try.
    expect(await sessionIdToFill("room", "c1", "lyra", NAME)).toBe(second);
    deleted.add(second);
    expect([id, second]).not.toContain(await sessionIdToFill("room", "c1", "lyra", NAME));
    db.getUploadedSessionState.mockImplementation(down);
    await expect(sessionIdToFill("room", "c1", "lyra", NAME)).rejects.toThrow("database down");
  });
});

describe("whatBecameOf", () => {
  it("tells of what was sent under a name after its session was deleted", async () => {
    const named = ["room", "c1", "lyra", NAME] as const;
    const states = new Map<string, string>();
    db.getUploadedSessionState.mockImplementation(async (id) => states.get(id) ?? null);
    const first = await sessionIdToFill(...named);
    expect(await whatBecameOf(...named)).toEqual({ state: "none", sessionId: first });
    states.set(first, "deleted");
    const second = await sessionIdToFill(...named);
    expect(await whatBecameOf(...named)).toEqual({ state: "deleted", sessionId: second });
    storage.noted.add(second);
    expect(await whatBecameOf(...named)).toEqual({ state: "pending", sessionId: second });
    states.set(second, "saved");
    expect(await whatBecameOf(...named)).toEqual({ state: "saved", sessionId: second });
  });
});

describe("uploadState", () => {
  it("tells what became of an upload", async () => {
    expect(await uploadState("room-1")).toBe("none");
    await whileArriving("room-1", async () => {
      await whileArriving("room-1", async () => {});
      expect(await uploadState("room-1")).toBe("arriving");
      expect(await uploadState("room-2")).toBe("none");
    });
    await expect(whileArriving("room-1", down)).rejects.toThrow();
    expect(await uploadState("room-1")).toBe("none");
    storage.noted.add("room-1");
    expect(await uploadState("room-1")).toBe("pending");
    db.getUploadedSessionState.mockResolvedValue("saved");
    expect(await uploadState("room-1")).toBe("saved");
  });

  it("can say that an upload is safe while the database is away, but not that it isn't", async () => {
    db.getUploadedSessionState.mockImplementation(down);
    await expect(uploadState("room-1")).rejects.toThrow("database down");
    storage.noted.add("room-1");
    expect(await uploadState("room-1")).toBe("pending");
  });

  it("never takes a note it can't read for none", async () => {
    storage.isUploadNoted.mockImplementation(down);
    await expect(uploadState("room-1")).rejects.toThrow();
    db.getUploadedSessionState.mockResolvedValue("saved");
    expect(await uploadState("room-1")).toBe("saved");
  });

  it("knows an upload whose session the worker makes meanwhile", async () => {
    let made = false;
    db.getUploadedSessionState.mockImplementation(async () => (made ? "saved" : null));
    storage.isUploadNoted.mockImplementation(async () => {
      await Promise.resolve();
      // The note went, because the session is there.
      made = true;
      return false;
    });
    expect(await uploadState("room-1")).toBe("saved");
  });
});

const failure = (name: string, status?: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

describe("listStuckUploads", () => {
  const now = new Date("2026-12-23T18:00:00Z");
  it("lists those that have waited over an hour, with their campaign", async () => {
    const old = { sessionId: "room-old", since: new Date("2026-12-23T16:59:00Z") };
    const fresh = { sessionId: "room-new", since: new Date("2026-12-23T17:30:00Z") };
    const broken = { sessionId: "room-broken", since: new Date("2026-12-23T16:00:00Z") };
    storage.listStoredUploads.mockResolvedValue([broken, old, fresh]);
    storage.readStoredUpload.mockImplementation(async (sessionId) => {
      if (sessionId === "room-broken") throw new SyntaxError("no JSON");
      return upload;
    });
    expect(await listStuckUploads(now)).toEqual({
      error: null,
      uploads: [
        { ...broken, campaign: null },
        { ...old, campaign: { id: "c1", name: "The Drowned Index" } },
      ],
    });
    // With the dates from the list, so storage isn't asked for each again.
    expect(storage.readStoredUpload.mock.calls).toEqual([
      ["room-broken", broken.since],
      ["room-old", old.since],
    ]);
  });

  it("leaves out an upload whose session is there though its note is left", async () => {
    const since = new Date("2026-12-23T16:00:00Z");
    const made = { sessionId: "room-made", since };
    const waiting = { sessionId: "room-waiting", since };
    storage.listStoredUploads.mockResolvedValue([made, waiting]);
    storage.readStoredUpload.mockResolvedValue(upload);
    db.listMadeSessions.mockResolvedValueOnce(new Set(["room-made"]));
    const { uploads } = await listStuckUploads(now);
    expect(uploads.map(({ sessionId }) => sessionId)).toEqual(["room-waiting"]);
  });

  it.each([
    ["refused", failure("AccessDenied", 403)],
    ["refused", failure("InvalidAccessKeyId", 401)],
    ["other", failure("NoSuchBucket", 404)],
    ["other", failure("InternalError", 500)],
    ["other", new Error("connect ECONNREFUSED")],
  ])("tells a listing that was %s: %s", async (kind, error) => {
    storage.listStoredUploads.mockRejectedValue(error);
    expect(await listStuckUploads(now)).toEqual({
      uploads: [],
      error: { kind, said: String(error) },
    });
  });

  it("doesn't hold the page up for storage that is slow", async () => {
    storage.listStoredUploads.mockReturnValue(new Promise(() => undefined));
    const answer = listStuckUploads(now);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await answer).toEqual({
      uploads: [],
      error: { kind: "slow", said: "Error: no answer within 5 seconds" },
    });
  });

  it("lists them without their campaigns when the names can't be read", async () => {
    const old = { sessionId: "room-old", since: new Date("2026-12-23T16:59:00Z") };
    storage.listStoredUploads.mockResolvedValue([old]);
    storage.readStoredUpload.mockResolvedValue(upload);
    db.getUploadCampaignNames.mockRejectedValueOnce(new Error("database down"));
    expect(await listStuckUploads(now)).toEqual({
      uploads: [{ ...old, campaign: null }],
      error: null,
    });
  });
});
