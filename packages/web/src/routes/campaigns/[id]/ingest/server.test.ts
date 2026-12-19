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

async function multipart(
  tracks: Track[],
): Promise<{ body: Uint8Array<ArrayBuffer>; contentType: string }> {
  const form = new FormData();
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

async function upload(user: string | null, tracks: Track[]) {
  const { body, contentType } = await multipart(tracks);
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
