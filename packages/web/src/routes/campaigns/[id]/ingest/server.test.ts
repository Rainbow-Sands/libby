import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAMPAIGN,
  DM,
  OUTSIDER,
  PLAYER,
  REMOVED,
  resetAccess,
  resetAccessQueries,
} from "../../../../test/campaign-access.ts";
import { outcome, routeEvent } from "../../../../test/route.ts";

// "A file per player": any member uploads one recording per speaker, and
// each file streams to the audio bucket as the form arrives.

const db = vi.hoisted(() => ({
  createTrackUploadSession: vi.fn(async (_input: unknown) => "run-1"),
}));
vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../../test/campaign-access.ts");
  return { ...actual, ...accessQueries, ...db };
});

interface CreatedSession {
  id: string;
  campaignId: string;
  startedAt: Date;
  tracks: { segmentId: string; audioObjectKey: string; userId: string; username: string }[];
}
function created(): CreatedSession | undefined {
  return db.createTrackUploadSession.mock.calls[0]?.[0] as CreatedSession | undefined;
}

const storage = vi.hoisted(() => ({
  // What each upload received, by object key.
  received: new Map<string, string>(),
  onChunk: null as (() => void) | null,
  uploadStream: vi.fn(),
  deleteObjects: vi.fn(async () => []),
}));
vi.mock("@rainbot/storage", () => ({
  getAudioStorage: () => storage,
  audioObjectKey: (sessionId: string, segmentId: string, file: string) =>
    `audio/${sessionId}/${segmentId}/${file}`,
}));

const route = await import("./+page.server.ts");
const speakers = await import("./speakers/+server.ts");

type Track = { userId: string; name: string; audio: string };

// When the session was played, as the browser sends it.
const PLAYED_AT = "2026-12-12T23:30:00.000Z";

async function multipart(
  tracks: Track[],
  playedAt: string | null = PLAYED_AT,
): Promise<{ body: Uint8Array<ArrayBuffer>; contentType: string }> {
  const form = new FormData();
  if (playedAt !== null) form.append("playedAt", playedAt);
  for (const track of tracks) {
    form.append("userId", track.userId);
    form.append("audio", new File([track.audio], track.name));
  }
  const response = new Response(form);
  return {
    body: new Uint8Array(await response.arrayBuffer()),
    contentType: response.headers.get("content-type")!,
  };
}

function submit(user: string | null, request: Request) {
  const url = `http://localhost/campaigns/${CAMPAIGN}/ingest`;
  return outcome(() =>
    route.actions.default(
      routeEvent(route.actions.default, { user, url, request, params: { id: CAMPAIGN } }) as never,
    ),
  );
}

async function upload(user: string | null, tracks: Track[], playedAt?: string | null) {
  const { body, contentType } = await multipart(tracks, playedAt);
  return submit(
    user,
    new Request("http://localhost/", {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    }),
  );
}

// What sound looks like, for files that must pass as recordings.
const sound = (text: string) => `OggS\0${text}`;
const TRACKS: Track[] = [
  { userId: DM, name: "1-dm.flac", audio: sound("dm audio") },
  { userId: PLAYER, name: "2-player.ogg", audio: sound("player audio") },
];

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.clearAllMocks();
  storage.received.clear();
  storage.onChunk = null;
  storage.uploadStream.mockImplementation(async (key: string, body: AsyncIterable<Buffer>) => {
    let text = "";
    for await (const chunk of body) {
      text += chunk.toString();
      storage.onChunk?.();
    }
    storage.received.set(key, text);
  });
});

describe("ingest action (a file per player)", () => {
  it.each([DM, PLAYER])("streams every file from %s and starts the session", async (user) => {
    const result = await upload(user, TRACKS);

    expect(result).toEqual({
      kind: "redirect",
      status: 303,
      location: `/campaigns/${CAMPAIGN}`,
    });
    expect([...storage.received.values()]).toEqual([sound("dm audio"), sound("player audio")]);
    // One session, with a track per file for the worker to cut into clips.
    const session = created()!;
    expect(session.campaignId).toBe(CAMPAIGN);
    expect(session.tracks.map((track) => track.userId)).toEqual([DM, PLAYER]);
    expect(session.tracks.map((track) => track.segmentId)).toEqual(["track-01", "track-02"]);
    expect(session.tracks[0]!.audioObjectKey).toMatch(/\.flac$/);
    expect(session.tracks[1]!.audioObjectKey).toMatch(/\.ogg$/);
    // Each track's object key is the one its audio was streamed to.
    expect([...storage.received.keys()]).toEqual(
      session.tracks.map((track) => track.audioObjectKey),
    );
  });

  it("starts the session when it was played, not when it was uploaded", async () => {
    await upload(DM, TRACKS);

    // Every track, and every clip the worker cuts from it, is dated from
    // this start (tracks.db.test.ts, split-track.test.ts).
    expect(created()!.startedAt).toEqual(new Date(PLAYED_AT));
  });

  it.each([
    ["missing", null],
    ["not a time", "next Thursday"],
  ])("asks when the session was played when the date is %s", async (_case, playedAt) => {
    const result = await upload(DM, TRACKS, playedAt);

    expect(result).toEqual({
      kind: "fail",
      status: 400,
      data: { message: "Choose when the session was played." },
    });
    expect(storage.uploadStream).not.toHaveBeenCalled();
    expect(db.createTrackUploadSession).not.toHaveBeenCalled();
  });

  it("starts storing the first file before the rest of the form has arrived", async () => {
    const big = sound("x".repeat(64 * 1024));
    const { body, contentType } = await multipart([
      { userId: DM, name: "1-dm.flac", audio: big },
      { userId: PLAYER, name: "2-player.ogg", audio: sound("player audio") },
    ]);
    // Hold the second file back until the bucket has seen the first one's
    // bytes: a handler that buffered the whole body would wait forever.
    const split = new TextDecoder().decode(body).indexOf("2-player.ogg");
    const firstChunk = new Promise<void>((resolve) => (storage.onChunk = resolve));
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(body.slice(0, split));
        await firstChunk;
        controller.enqueue(body.slice(split));
        controller.close();
      },
    });
    const result = await submit(
      DM,
      new Request("http://localhost/", {
        method: "POST",
        headers: { "content-type": contentType },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );

    expect(result).toMatchObject({ kind: "redirect" });
    expect([...storage.received.values()]).toEqual([big, sound("player audio")]);
  });

  // The browser closes the tab mid-upload, or the body goes over
  // BODY_SIZE_LIMIT (adapter-node errors the body stream either way). The
  // file being stored must fail with it, rather than wait forever.
  it.each([
    ["the browser disconnects", new Error("aborted")],
    [
      "the body goes over BODY_SIZE_LIMIT",
      Object.assign(new Error("request body size exceeded BODY_SIZE_LIMIT"), { status: 413 }),
    ],
  ])("stops and removes the stored audio when %s partway through a file", async (_case, cause) => {
    const { body, contentType } = await multipart([
      { userId: PLAYER, name: "1-player.ogg", audio: sound("player audio") },
      { userId: DM, name: "2-dm.flac", audio: sound("x".repeat(64 * 1024)) },
    ]);
    // Send the first file and part of the second, then fail once the bucket
    // has started on the second one.
    const cut = new TextDecoder().decode(body).indexOf("2-dm.flac") + 32 * 1024;
    let chunks = 0;
    const secondFileStarted = new Promise<void>((resolve) => {
      storage.onChunk = () => {
        if (storage.received.size === 1 && ++chunks === 1) resolve();
      };
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(body.slice(0, cut));
        await secondFileStarted;
        controller.error(cause);
      },
    });
    const uploads = storage.uploadStream.mock.results;

    await expect(
      submit(
        PLAYER,
        new Request("http://localhost/", {
          method: "POST",
          headers: { "content-type": contentType },
          body: stream,
          duplex: "half",
        } as RequestInit),
      ),
    ).rejects.toBe(cause);
    // The second upload saw the failure (a real upload aborts on it).
    await expect(uploads[1]!.value).rejects.toBe(cause);
    expect(db.createTrackUploadSession).not.toHaveBeenCalled();
    const keys = storage.uploadStream.mock.calls.map((call) => (call as unknown[])[0]);
    expect(keys).toHaveLength(2);
    expect(storage.deleteObjects).toHaveBeenCalledWith(keys);
  });

  it("turns down more recordings than Libby takes, rather than dropping some", async () => {
    const files = Array.from({ length: 51 }, (_, index) => ({
      userId: PLAYER,
      name: `${index}.ogg`,
      audio: sound("audio"),
    }));
    const result = await upload(PLAYER, files);

    expect(result).toMatchObject({
      kind: "fail",
      status: 400,
      data: { message: "Libby can take up to 50 recordings in one upload." },
    });
    expect(db.createTrackUploadSession).not.toHaveBeenCalled();
    // Whatever was stored before Libby saw the 51st file is removed.
    const removed = storage.deleteObjects.mock.calls.flat(2);
    expect(removed).toEqual(expect.arrayContaining([...storage.received.keys()]));
  });

  it("turns down a field too long to read, rather than cutting it short", async () => {
    const result = await upload(PLAYER, [
      { userId: "x".repeat(5000), name: "1.ogg", audio: sound("audio") },
    ]);
    expect(result).toMatchObject({ kind: "fail", status: 400, data: { message: /couldn't read/ } });
    expect(storage.uploadStream).not.toHaveBeenCalled();
  });

  it("turns down a body that is not a form", async () => {
    const result = await submit(
      PLAYER,
      new Request("http://localhost/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(result).toMatchObject({ kind: "fail", status: 400, data: { message: /couldn't read/ } });
  });

  it("removes the stored audio when the session can't be saved", async () => {
    db.createTrackUploadSession.mockRejectedValueOnce(new Error("database down"));

    await expect(upload(DM, TRACKS)).rejects.toThrow("database down");
    expect(storage.deleteObjects).toHaveBeenCalledWith([...storage.received.keys()]);
    expect(storage.received.size).toBe(2);
  });

  it.each([
    [
      "notes",
      { userId: DM, name: "notes.txt", audio: "x".repeat(64 * 1024) },
      "notes.txt isn't a recording Libby can read.",
    ],
    [
      "an archive",
      { userId: DM, name: "craig.zip", audio: "PK\x03\x04\0\0" },
      "craig.zip is an archive, such as a ZIP. Unpack it and choose the recordings inside.",
    ],
    ["an empty file", { userId: DM, name: "3.ogg", audio: "" }, "3.ogg is empty."],
    [
      "a speaker from outside the campaign",
      { userId: OUTSIDER, name: "4.ogg", audio: sound("audio") },
      "The speaker chosen for 4.ogg is no longer in this campaign.",
    ],
  ])("keeps the other recordings beside %s, and says what it left out", async (_what, bad, why) => {
    const result = await upload(DM, [TRACKS[0]!, bad, TRACKS[1]!]);

    const session = created()!;
    expect(result).toEqual({
      kind: "ok",
      value: {
        saved: { url: `/campaigns/${CAMPAIGN}/sessions/${session.id}`, unused: [why] },
      },
    });
    expect(session.tracks.map((track) => track.userId)).toEqual([DM, PLAYER]);
    // Nothing of the other one was stored, so nothing is left behind.
    expect([...storage.received.keys()]).toEqual(session.tracks.map((t) => t.audioObjectKey));
    expect([...storage.received.values()]).toEqual(TRACKS.map((track) => track.audio));
    expect(storage.deleteObjects).not.toHaveBeenCalled();
  });

  it("goes by content, not by name", async () => {
    const file = { userId: DM, name: "Voice memo 12.wma (1)", audio: sound("dm audio") };
    expect(await upload(DM, [file, { ...file, name: "memo" }])).toMatchObject({ kind: "redirect" });
    expect(created()!.tracks.map((t) => t.audioObjectKey.split("/").at(-1))).toEqual([
      "track-01.audio",
      "track-02.audio",
    ]);
  });

  it("says how to fix it when no file can be used", async () => {
    const notes = { userId: DM, name: "notes.txt", audio: "hello" };
    expect(await upload(DM, [notes, { ...notes, name: "2.ogg", audio: "" }])).toEqual({
      kind: "fail",
      status: 400,
      data: {
        message:
          "notes.txt isn't a recording Libby can read. Try exporting it as MP3 or WAV. 2.ogg is empty.",
        playedAt: PLAYED_AT,
      },
    });
    expect(storage.uploadStream).not.toHaveBeenCalled();
    expect(db.createTrackUploadSession).not.toHaveBeenCalled();
  });

  it("turns down a form with no recordings", async () => {
    const result = await upload(DM, []);
    expect(result).toMatchObject({ kind: "fail", status: 400 });
    expect(db.createTrackUploadSession).not.toHaveBeenCalled();
  });

  it("asks for other speakers when nobody chosen is in the campaign any more", async () => {
    const gone = { userId: REMOVED, name: "1.ogg", audio: sound("audio") };
    expect(await upload(DM, [gone, { ...gone, name: "2.ogg" }])).toMatchObject({
      kind: "fail",
      status: 400,
      data: {
        message:
          "The speaker chosen for 1.ogg is no longer in this campaign. " +
          "The speaker chosen for 2.ogg is no longer in this campaign. " +
          "Choose another speaker and try again.",
      },
    });
    expect(storage.uploadStream).not.toHaveBeenCalled();
  });

  it("hands back the date played with a refusal, so the form keeps it", async () => {
    const refused = await upload(DM, [{ userId: "stranger", name: "3.flac", audio: "x" }]);
    expect(refused).toMatchObject({ kind: "fail", status: 400, data: { playedAt: PLAYED_AT } });
    // The page starts the field from it rather than from now (played-at.test.ts).
    const empty = await upload(DM, []);
    expect(empty).toMatchObject({ kind: "fail", data: { playedAt: PLAYED_AT } });
  });

  it.each([OUTSIDER, REMOVED])("refuses %s, who is not in the campaign", async (user) => {
    const result = await upload(user, TRACKS);
    expect(result).toMatchObject({ kind: "error", status: 403 });
    expect(storage.uploadStream).not.toHaveBeenCalled();
  });

  it("asks a signed-out visitor to log in", async () => {
    const result = await upload(null, TRACKS);
    expect(result).toMatchObject({ kind: "error", status: 401 });
  });
});

describe("who can be chosen as a speaker now", () => {
  const ask = (user: string | null) =>
    outcome(() =>
      speakers.GET(routeEvent(speakers.GET, { user, params: { id: CAMPAIGN } }) as never),
    );

  it("lists the campaign's members to one of them", async () => {
    const result = await ask(PLAYER);
    const { members } = await ((result as { value: Response }).value.json() as Promise<{
      members: { id: string }[];
    }>);
    expect(members.map(({ id }) => id)).toEqual([DM, PLAYER]);
  });

  it.each([
    [OUTSIDER, 403],
    [REMOVED, 403],
    [null, 401],
  ])("refuses %s", async (user, status) => {
    expect(await ask(user)).toMatchObject({ kind: "error", status });
  });
});
