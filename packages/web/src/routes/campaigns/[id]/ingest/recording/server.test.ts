import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN,
  CAMPAIGN,
  DM,
  OUTSIDER,
  PLAYER,
  REMOVED,
  resetAccess,
  resetAccessQueries,
} from "../../../../../test/campaign-access.ts";
import { UPLOAD_NOT_SAVED, UPLOAD_UNCERTAIN } from "$lib/upload-result";
import { outcome, routeEvent } from "../../../../../test/route.ts";
import {
  resetUploadStorage,
  uploadStorage as storage,
} from "../../../../../test/upload-storage.ts";

// A single-microphone upload: any member of the campaign may send one, and
// the file streams straight to the audio bucket.

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../../../test/campaign-access.ts");
  return {
    ...actual,
    ...accessQueries,
    getUploadedSessionState: vi.fn(async () => null),
  };
});

vi.mock(
  "@rainbot/storage",
  async () => (await import("../../../../../test/upload-storage.ts")).uploadStorageModule,
);

const db = await import("@rainbot/db");
const route = await import("./+server.ts");

const PLAYED_AT = "2026-11-28T23:30:00.000Z";

function upload(
  user: string | null,
  query: Record<string, string> = { name: "table.m4a", playedAt: PLAYED_AT, speakers: "4" },
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> = new Uint8Array([1, 2, 3, 4]),
) {
  const url = `http://localhost/campaigns/${CAMPAIGN}/ingest/recording?${new URLSearchParams(query)}`;
  const request = new Request(url, {
    method: "POST",
    headers: { "content-type": "audio/mp4" },
    body,
    duplex: "half",
  } as RequestInit);
  return outcome(async () => {
    const response = (await route.POST(
      routeEvent(route.POST, { user, url, request, params: { id: CAMPAIGN } }) as never,
    )) as Response;
    return { status: response.status, body: await response.json() };
  });
}

// A recording in pieces, as a browser sends one, and how many were read.
function inPieces(count = 20) {
  let read = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (read === count) return controller.close();
        read++;
        controller.enqueue(new Uint8Array(64 * 1024).fill(1));
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, read: () => read };
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.clearAllMocks();
  resetUploadStorage();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

const notSaved = { kind: "error", status: 503, message: UPLOAD_NOT_SAVED };

describe("POST ingest/recording", () => {
  it.each([DM, PLAYER])("takes a recording from %s and starts finding voices", async (user) => {
    const result = await upload(user);

    expect(result).toMatchObject({
      kind: "ok",
      value: { status: 200, body: { url: expect.stringMatching(/\/sessions\/room-/) } },
    });
    expect(storage.uploadStream).toHaveBeenCalledWith(
      expect.stringMatching(/^sessions\/room-.*\/recording\.m4a$/),
      expect.anything(),
      "audio/mp4",
    );
    expect(storage.settleStoredUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignId: CAMPAIGN,
        startedAt: new Date(PLAYED_AT),
        expectedSpeakers: 4,
      }),
    );
  });

  it("leaves the number of voices to Libby when the uploader isn't sure", async () => {
    await upload(PLAYER, { name: "table.mp3", playedAt: PLAYED_AT });
    expect(storage.settleStoredUpload).toHaveBeenCalledWith(
      expect.objectContaining({ expectedSpeakers: null }),
    );
  });

  it("says that nothing was saved when the database is away from the start", async () => {
    vi.mocked(db.getCampaignAccess).mockRejectedValueOnce(new Error("database down"));
    // A browser reads the answer only once it has sent everything.
    const body = inPieces();
    expect(await upload(PLAYER, undefined, body.stream)).toMatchObject(notSaved);
    expect(body.read()).toBe(20);
    expect(storage.uploadStream).not.toHaveBeenCalled();
  });

  it("reads past the rest of a recording that storage doesn't take", async () => {
    storage.uploadStream.mockRejectedValueOnce(new Error("storage down"));
    const body = inPieces();
    expect(await upload(PLAYER, undefined, body.stream)).toMatchObject(notSaved);
    await vi.waitFor(() => expect(body.read()).toBe(20));
  });

  it.each([OUTSIDER, REMOVED, ADMIN])("refuses %s, who is not in the campaign", async (user) => {
    expect(await upload(user)).toMatchObject({ kind: "error", status: 403 });
    expect(storage.uploadStream).not.toHaveBeenCalled();
  });

  it("takes an upload whatever billing says, without asking", async () => {
    vi.mocked(db.getCampaignDmState).mockRejectedValue(new Error("db down"));
    expect(await upload(PLAYER)).toMatchObject({ kind: "ok" });
    expect(storage.uploadStream).toHaveBeenCalledOnce();
    expect(storage.settleStoredUpload).toHaveBeenCalledOnce();
    expect(db.getCampaignDmState).not.toHaveBeenCalled();
  });

  it("needs a login", async () => {
    expect(await upload(null)).toMatchObject({ kind: "error", status: 401 });
  });

  it.each([
    ["no session date", { name: "table.m4a", playedAt: "" }],
    ["an impossible number of voices", { name: "table.m4a", playedAt: PLAYED_AT, speakers: "0" }],
  ])("refuses %s before saving anything", async (_case, query) => {
    expect(await upload(PLAYER, query)).toMatchObject({ kind: "error", status: 400 });
    expect(storage.uploadStream).not.toHaveBeenCalled();
    expect(storage.settleStoredUpload).not.toHaveBeenCalled();
  });

  it.each([
    ["%PDF-1.4", "table.m4a isn't a recording Libby can read. Try exporting it as MP3 or WAV."],
    ["", "table.m4a is empty."],
  ])("refuses a file by what it holds (%j), whatever its name", async (text, message) => {
    const result = await upload(PLAYER, undefined, new TextEncoder().encode(text));
    expect(result).toMatchObject({ kind: "error", status: 400, message });
    expect(storage.uploadStream).not.toHaveBeenCalled();
    expect(storage.settleStoredUpload).not.toHaveBeenCalled();
  });

  it("takes a file whose name says nothing", async () => {
    expect(await upload(PLAYER, { name: "memo", playedAt: PLAYED_AT })).toMatchObject({
      kind: "ok",
    });
  });

  it("answers what was saved", async () => {
    storage.uploadStream.mockRejectedValueOnce(new Error("storage down"));
    expect(await upload(PLAYER)).toMatchObject(notSaved);

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    storage.settleStoredUpload.mockRejectedValue(new Error("database down"));
    const later = async () => {
      const answer = upload(PLAYER);
      for (let i = 0; i < 50; i++) await vi.advanceTimersByTimeAsync(100);
      return answer;
    };
    expect(await later()).toEqual({ kind: "ok", value: { status: 202, body: { pending: true } } });

    storage.noteStoredUpload.mockRejectedValue(new Error("storage down"));
    expect(await later()).toMatchObject(notSaved);
    // Away from here on, and not yet when the upload began.
    vi.mocked(db.getUploadedSessionState).mockResolvedValueOnce(null);
    vi.mocked(db.getUploadedSessionState).mockImplementation(async () => {
      throw new Error("database down");
    });
    expect(await later()).toMatchObject({ status: 503, message: UPLOAD_UNCERTAIN });
    vi.useRealTimers();
    vi.mocked(db.getUploadedSessionState).mockResolvedValue(null);
  });

  it("gives an upload sent again the same session, under other keys", async () => {
    const query = { name: "table.m4a", playedAt: PLAYED_AT, upload: "a".repeat(32) };
    for (const user of [PLAYER, PLAYER, DM]) await upload(user, query);
    const made = storage.settleStoredUpload.mock.calls.map(([stored]) => stored.sessionId);
    expect(made[1]).toBe(made[0]);
    // Nobody reaches someone else's upload by its name.
    expect(made[2]).not.toBe(made[0]);
    expect(storage.received.size).toBe(3);
  });
});
