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

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../../test/campaign-access.ts");
  return { ...actual, ...accessQueries };
});

const worker = vi.hoisted(() => ({
  audioMimeType: vi.fn(() => "audio/ogg"),
  startRecordingSession: vi.fn(async () => "run-1"),
  registerAudioSegment: vi.fn(async () => undefined),
  beginSessionShutdown: vi.fn(async () => undefined),
  completeUploadedAudioSegment: vi.fn(async () => undefined),
  finishSessionShutdown: vi.fn(async () => undefined),
}));
vi.mock("@rainbot/worker", () => worker);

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

const TRACKS: Track[] = [
  { userId: DM, name: "1-dm.flac", audio: "dm audio" },
  { userId: PLAYER, name: "2-player.ogg", audio: "player audio" },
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
    expect([...storage.received.values()]).toEqual(["dm audio", "player audio"]);
    expect(worker.startRecordingSession).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: CAMPAIGN, source: "tracks", channelId: "manual" }),
    );
    const segments = worker.registerAudioSegment.mock.calls.map(
      (call) => (call as unknown[])[2] as { segmentId: string; audioFile: string; userId: string },
    );
    expect(segments.map((segment) => segment.userId)).toEqual([DM, PLAYER]);
    expect(segments[0]!.audioFile).toMatch(/\.flac$/);
    expect(segments[1]!.audioFile).toMatch(/\.ogg$/);
    // Each segment's object key is the one its audio was streamed to.
    const sessionId = (worker.startRecordingSession.mock.calls[0] as unknown[])[0] as {
      id: string;
    };
    expect([...storage.received.keys()]).toEqual(
      segments.map((segment) => `audio/${sessionId.id}/${segment.segmentId}/${segment.audioFile}`),
    );
    expect(worker.beginSessionShutdown).toHaveBeenCalledTimes(1);
    expect(worker.completeUploadedAudioSegment).toHaveBeenCalledTimes(2);
    expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(1);
  });

  it("dates the session and every recording from when it was played", async () => {
    await upload(DM, TRACKS);

    expect(worker.startRecordingSession).toHaveBeenCalledWith(
      expect.objectContaining({ startedAt: new Date(PLAYED_AT) }),
    );
    const timestamps = worker.registerAudioSegment.mock.calls.map(
      (call) => ((call as unknown[])[2] as { timestamp: string }).timestamp,
    );
    expect(timestamps).toEqual([PLAYED_AT, PLAYED_AT]);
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
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("starts storing the first file before the rest of the form has arrived", async () => {
    const big = "x".repeat(64 * 1024);
    const { body, contentType } = await multipart([
      { userId: DM, name: "1-dm.flac", audio: big },
      { userId: PLAYER, name: "2-player.ogg", audio: "player audio" },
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
    expect([...storage.received.values()]).toEqual([big, "player audio"]);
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
      { userId: PLAYER, name: "1-player.ogg", audio: "player audio" },
      { userId: DM, name: "2-dm.flac", audio: "x".repeat(64 * 1024) },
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
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    const keys = storage.uploadStream.mock.calls.map((call) => (call as unknown[])[0]);
    expect(keys).toHaveLength(2);
    expect(storage.deleteObjects).toHaveBeenCalledWith(keys);
  });

  it("stops at a rejected file while it is still arriving, and still answers", async () => {
    const { body, contentType } = await multipart([
      { userId: DM, name: "notes.txt", audio: "x".repeat(64 * 1024) },
      TRACKS[1]!,
    ]);
    // Libby sees the bad file's name before the rest of it has arrived.
    const cut = new TextDecoder().decode(body).indexOf("notes.txt") + 1024;
    let sendRest!: () => void;
    const rest = new Promise<void>((resolve) => (sendRest = resolve));
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(body.slice(0, cut));
        await rest;
        controller.enqueue(body.slice(cut));
        controller.close();
      },
    });
    const result = submit(
      DM,
      new Request("http://localhost/", {
        method: "POST",
        headers: { "content-type": contentType },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    sendRest();

    await expect(result).resolves.toMatchObject({
      kind: "fail",
      status: 400,
      data: { message: /not a supported/ },
    });
    expect(storage.uploadStream).not.toHaveBeenCalled();
  });

  it("turns down more recordings than Libby takes, rather than dropping some", async () => {
    const tracks = Array.from({ length: 51 }, (_, index) => ({
      userId: PLAYER,
      name: `${index}.ogg`,
      audio: "audio",
    }));
    const result = await upload(PLAYER, tracks);

    expect(result).toMatchObject({
      kind: "fail",
      status: 400,
      data: { message: "Libby can take up to 50 recordings in one upload." },
    });
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    // Whatever was stored before Libby saw the 51st file is removed.
    const removed = storage.deleteObjects.mock.calls.flat(2);
    expect(removed).toEqual(expect.arrayContaining([...storage.received.keys()]));
  });

  it("turns down a field too long to read, rather than cutting it short", async () => {
    const result = await upload(PLAYER, [
      { userId: "x".repeat(5000), name: "1.ogg", audio: "audio" },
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

  it.each(["startRecordingSession", "registerAudioSegment"] as const)(
    "removes the stored audio when %s fails",
    async (step) => {
      worker[step].mockRejectedValueOnce(new Error("database down"));

      await expect(upload(DM, TRACKS)).rejects.toThrow("database down");
      expect(storage.deleteObjects).toHaveBeenCalledWith([...storage.received.keys()]);
      expect(storage.received.size).toBe(2);
    },
  );

  it.each([
    ["an unsupported file", [{ userId: DM, name: "notes.txt", audio: "hello" }], /not a supported/],
    [
      "a speaker from outside the campaign",
      [{ userId: OUTSIDER, name: "1.ogg", audio: "audio" }],
      /must belong to this campaign/,
    ],
    ["an empty file", [{ userId: DM, name: "1.ogg", audio: "" }], /non-empty audio file/],
  ])("turns down %s and keeps none of the files", async (_case, bad, message) => {
    const result = await upload(DM, [TRACKS[0]!, ...bad, TRACKS[1]!]);

    expect(result).toMatchObject({ kind: "fail", status: 400, data: { message } });
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    const kept = [...storage.received.keys()];
    expect(storage.deleteObjects).toHaveBeenCalledWith(kept);
    // Libby stopped at the problem: the recording after it was never stored.
    expect([...storage.received.values()]).not.toContain("player audio");
  });

  it("turns down a form with no recordings", async () => {
    const result = await upload(DM, []);
    expect(result).toMatchObject({ kind: "fail", status: 400 });
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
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
