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
import { outcome, routeEvent } from "../../../../../test/route.ts";

// A single-microphone upload: any member of the campaign may send one, and
// the file streams straight to the audio bucket.

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../../../test/campaign-access.ts");
  return {
    ...actual,
    ...accessQueries,
    createRoomRecordingSession: vi.fn(async () => "run-1"),
  };
});

const storage = vi.hoisted(() => ({
  uploadStream: vi.fn(async (_key: string, body: AsyncIterable<Buffer>) => {
    let bytes = 0;
    for await (const chunk of body) bytes += chunk.length;
    return bytes;
  }),
}));
vi.mock("@rainbot/storage", () => ({
  getAudioStorage: () => storage,
  recordingObjectKey: (sessionId: string, name: string) => `rooms/${sessionId}/${name}`,
}));

const db = await import("@rainbot/db");
const route = await import("./+server.ts");

const PLAYED_AT = "2026-11-28T23:30:00.000Z";

function upload(
  user: string | null,
  query: Record<string, string> = { name: "table.m4a", playedAt: PLAYED_AT, speakers: "4" },
  body = new Uint8Array([1, 2, 3, 4]),
) {
  const url = `http://localhost/campaigns/${CAMPAIGN}/ingest/recording?${new URLSearchParams(query)}`;
  const request = new Request(url, {
    method: "POST",
    headers: { "content-type": "audio/mp4" },
    body,
  });
  return outcome(async () => {
    const response = (await route.POST(
      routeEvent(route.POST, { user, url, request, params: { id: CAMPAIGN } }) as never,
    )) as Response;
    return { status: response.status, body: await response.json() };
  });
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.clearAllMocks();
});

describe("POST ingest/recording", () => {
  it.each([DM, PLAYER])("takes a recording from %s and starts finding voices", async (user) => {
    const result = await upload(user);

    expect(result).toMatchObject({
      kind: "ok",
      value: { status: 200, body: { url: expect.stringMatching(/\/sessions\/room-/) } },
    });
    expect(storage.uploadStream).toHaveBeenCalledWith(
      expect.stringMatching(/^rooms\/room-.*\/recording\.m4a$/),
      expect.anything(),
      "audio/mp4",
    );
    expect(db.createRoomRecordingSession).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignId: CAMPAIGN,
        startedAt: new Date(PLAYED_AT),
        expectedSpeakers: 4,
      }),
    );
  });

  it("leaves the number of voices to Libby when the uploader isn't sure", async () => {
    await upload(PLAYER, { name: "table.mp3", playedAt: PLAYED_AT });
    expect(db.createRoomRecordingSession).toHaveBeenCalledWith(
      expect.objectContaining({ expectedSpeakers: null }),
    );
  });

  it.each([OUTSIDER, REMOVED, ADMIN])("refuses %s, who is not in the campaign", async (user) => {
    expect(await upload(user)).toMatchObject({ kind: "error", status: 403 });
    expect(storage.uploadStream).not.toHaveBeenCalled();
  });

  it("takes an upload whatever billing says, without asking", async () => {
    vi.mocked(db.getCampaignDmState).mockRejectedValue(new Error("db down"));
    expect(await upload(PLAYER)).toMatchObject({ kind: "ok" });
    expect(storage.uploadStream).toHaveBeenCalledOnce();
    expect(db.createRoomRecordingSession).toHaveBeenCalledOnce();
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
    expect(db.createRoomRecordingSession).not.toHaveBeenCalled();
  });

  it.each([
    ["%PDF-1.4", "table.m4a isn't a recording Libby can read. Try exporting it as MP3 or WAV."],
    ["", "table.m4a is empty."],
  ])("refuses a file by what it holds (%j), whatever its name", async (text, message) => {
    const result = await upload(PLAYER, undefined, new TextEncoder().encode(text));
    expect(result).toMatchObject({ kind: "error", status: 400, message });
    expect(storage.uploadStream).not.toHaveBeenCalled();
    expect(db.createRoomRecordingSession).not.toHaveBeenCalled();
  });

  it("takes a file whose name says nothing", async () => {
    expect(await upload(PLAYER, { name: "memo", playedAt: PLAYED_AT })).toMatchObject({
      kind: "ok",
    });
  });
});
