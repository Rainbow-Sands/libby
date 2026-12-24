import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptLine, SilentRecordings } from "@rainbot/db";
import {
  ADMIN,
  CAMPAIGN,
  DM,
  OTHER_CAMPAIGN,
  OUTSIDER,
  PLAYER,
  REMOVED,
  resetAccess,
  resetAccessQueries,
} from "../../../../../../../test/campaign-access.ts";
import { outcome, routeEvent } from "../../../../../../../test/route.ts";

const SESSION = "55555555-5555-4555-8555-555555555555";

// Clips the worker has transcribed, in the order it finished them. Each poll
// returns those transcribed at or after the cursor, like the real query.
const live = vi.hoisted(() => ({
  clips: [] as { line: TranscriptLine; at: Date }[],
  status: "transcribing" as string | null,
  waitingFor: null as string | null,
  stalled: false,
  worldStalled: false,
  recordingDoubt: null as "silent" | "voice_lost" | null,
  regeneration: null as { kind: string; step: string; startedAt: Date } | null,
  sessionCampaign: "",
  silent: null as SilentRecordings | null,
}));

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../../../../../test/campaign-access.ts");
  return {
    ...actual,
    ...accessQueries,
    getSessionDetail: vi.fn(async (id: string) => ({ id, campaignId: live.sessionCampaign })),
    getCampaignCast: vi.fn(async () => [
      { userId: "player", username: "player", characterName: "Bramble" },
    ]),
    getRoomProgress: vi.fn(async () => null),
    getSilentRecordings: vi.fn(async () => live.silent),
    getSessionProgress: vi.fn(async () =>
      live.status
        ? {
            status: live.status,
            waitingFor: live.waitingFor,
            regeneration: live.regeneration,
            stalled: live.stalled,
            worldStalled: live.worldStalled,
            recordingDoubt: live.recordingDoubt,
            audioKept: null,
          }
        : null,
    ),
    listTranscribedSegments: vi.fn(async (_sessionId: string, since?: Date) => {
      const clips = live.clips.filter((clip) => !since || clip.at >= since);
      return {
        segments: clips.map((clip) => clip.line),
        latestTranscribedAt: clips.at(-1)?.at ?? null,
      };
    }),
    // The test's segments are already lines.
    transcriptLines: (segments: unknown[]) => segments,
  };
});

const { GET } = await import("./+server.ts");
const { listTranscribedSegments } = await import("@rainbot/db");

const URL_BASE = `http://localhost/campaigns/${CAMPAIGN}/sessions/${SESSION}/transcript/events`;

function line(id: string, second: number, userId = "player"): TranscriptLine {
  return {
    id,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
    userId,
    speaker: userId,
    characterName: null,
    text: `line ${id}`,
  };
}

function transcribe(id: string, second: number, at: number, userId = "player") {
  live.clips.push({
    line: line(id, second, userId),
    at: new Date(Date.UTC(2026, 0, 1, 1, 0, at)),
  });
}

function open(user: string | null, { since = null as string | null, campaign = CAMPAIGN } = {}) {
  const controller = new AbortController();
  const url = new URL(URL_BASE);
  if (since) url.searchParams.set("since", since);
  const event = routeEvent(GET, {
    user,
    url: url.href,
    params: { id: campaign, sessionId: SESSION },
    request: new Request(url, { signal: controller.signal }),
  });
  return { result: outcome(() => GET(event as never)), controller };
}

// One SSE message's event name and JSON data.
function parse(message: string): { event: string; data: any } {
  const fields = Object.fromEntries(
    message
      .trim()
      .split("\n")
      .map((field) => [field.slice(0, field.indexOf(":")), field.slice(field.indexOf(":") + 2)]),
  );
  return { event: fields.event, data: JSON.parse(fields.data) };
}
async function stream(user: string, options: { since?: string } = {}) {
  const { result, controller } = open(user, options);
  const settled = await result;
  if (settled.kind !== "ok") throw new Error(`expected a stream, got ${JSON.stringify(settled)}`);
  const response = settled.value as Response;
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // The next complete SSE message (comments included), as raw text.
  async function next(): Promise<string> {
    while (!buffer.includes("\n\n")) {
      // Let the handler's own work settle first, and move the clock on to its
      // next poll only when it is waiting.
      let read: ReadableStreamReadResult<Uint8Array> | undefined;
      void reader.read().then((chunk) => (read = chunk));
      await vi.advanceTimersByTimeAsync(0);
      for (let polls = 0; polls < 20; polls++) {
        if (read) break;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      if (!read) throw new Error("the stream sent nothing");
      if (read.done) return "<closed>";
      buffer += decoder.decode(read.value);
    }
    const end = buffer.indexOf("\n\n") + 2;
    const message = buffer.slice(0, end);
    buffer = buffer.slice(end);
    return message;
  }

  return { response, reader, next, controller };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetAccess();
  resetAccessQueries();
  vi.mocked(listTranscribedSegments).mockClear();
  live.clips = [];
  live.status = "transcribing";
  live.waitingFor = null;
  live.stalled = false;
  live.worldStalled = false;
  live.recordingDoubt = null;
  live.regeneration = null;
  live.sessionCampaign = CAMPAIGN;
});

afterEach(() => {
  vi.useRealTimers();
});

const silent = (n: number) => ({
  total: 3,
  players: [{ username: "Pip", silent: n, of: 3 }],
  nobody: false,
  tookTrialSlot: true,
});

describe("GET transcript/events: access", () => {
  it.each([DM, PLAYER, ADMIN])("streams to %s", async (user) => {
    const { response, reader } = await stream(user);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    await reader.cancel();
  });

  it.each([OUTSIDER, REMOVED])("refuses %s before streaming anything", async (user) => {
    expect(await open(user).result).toMatchObject({ kind: "error", status: 403 });
    expect(listTranscribedSegments).not.toHaveBeenCalled();
  });

  it("needs a login", async () => {
    expect(await open(null).result).toMatchObject({ kind: "error", status: 401 });
  });

  it("is a 404 through another campaign's URL", async () => {
    expect(await open(OUTSIDER, { campaign: OTHER_CAMPAIGN }).result).toMatchObject({
      kind: "error",
      status: 404,
    });
    expect(listTranscribedSegments).not.toHaveBeenCalled();
  });

  it("asks for a reload when the cursor can't be read", async () => {
    const result = await open(PLAYER, { since: "not-a-date" }).result;
    expect(result).toMatchObject({ kind: "error", status: 400 });
    expect((result as { message: string }).message).toMatch(/^Libby couldn't tell/);
  });
});

describe("GET transcript/events: events", () => {
  it("sends missed lines, then new ones and status, until processing ends", async () => {
    transcribe("a", 1, 0, "dm");
    transcribe("b", 2, 10);
    // The page has seen up to "a"; "b" was transcribed after its cursor.
    const { next } = await stream(PLAYER, {
      since: new Date(Date.UTC(2026, 0, 1, 1, 0, 5)).toISOString(),
    });

    const missed = parse(await next());
    expect(missed.event).toBe("lines");
    expect(missed.data.lines.map((l: TranscriptLine) => l.id)).toEqual(["b"]);
    // Characters come from the campaign cast; stats cover the whole session.
    expect(missed.data.lines[0].characterName).toBe("Bramble");
    expect(missed.data.stats).toEqual({
      turns: 2,
      speakers: [
        { userId: "dm", speaker: "dm", characterName: null },
        { userId: "player", speaker: "player", characterName: "Bramble" },
      ],
    });

    transcribe("c", 3, 20, "dm");
    expect(parse(await next())).toEqual({
      event: "status",
      data: {
        status: "transcribing",
        waitingFor: null,
        regeneration: null,
        stalled: false,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      },
    });
    expect(await next()).toBe(": keepalive\n\n");
    const fresh = parse(await next());
    expect(fresh.data.lines.map((l: TranscriptLine) => l.id)).toEqual(["c"]);
    expect(fresh.data.stats.turns).toBe(3);

    transcribe("d", 4, 30);
    live.status = "done";
    expect(parse(await next())).toEqual({
      event: "status",
      data: {
        status: "done",
        waitingFor: null,
        regeneration: null,
        stalled: false,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      },
    });
    // Lines that arrived with the final status still go out before complete.
    expect(parse(await next()).data.lines.map((l: TranscriptLine) => l.id)).toEqual(["d"]);
    expect(parse(await next())).toEqual({ event: "complete", data: { status: "done" } });
    expect(await next()).toBe("<closed>");
  });

  it("never sends a line twice when a poll overlaps the cursor", async () => {
    transcribe("a", 1, 0);
    const { next } = await stream(PLAYER);
    // No cursor: nothing missed, so the first message is the status.
    expect(parse(await next()).event).toBe("status");
    expect(await next()).toBe(": keepalive\n\n");
    // The next poll starts at "a"'s transcribedAt, so it returns "a" again.
    transcribe("b", 2, 0);
    live.status = "failed";
    expect(parse(await next())).toEqual({
      event: "status",
      data: {
        status: "failed",
        waitingFor: null,
        regeneration: null,
        stalled: false,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      },
    });
    const final = parse(await next());
    expect(final.data.lines.map((l: TranscriptLine) => l.id)).toEqual(["b"]);
    expect(parse(await next())).toEqual({ event: "complete", data: { status: "failed" } });
  });

  it("tells the page when processing starts or stops waiting on an AI setting", async () => {
    const { next } = await stream(PLAYER);
    expect(parse(await next()).data).toEqual({
      status: "transcribing",
      waitingFor: null,
      regeneration: null,
      stalled: false,
      worldStalled: false,
      recordingDoubt: null,
      audioKept: null,
    });
    expect(await next()).toBe(": keepalive\n\n");
    live.waitingFor = "transcription_no_model";
    expect(parse(await next())).toEqual({
      event: "status",
      data: {
        status: "transcribing",
        waitingFor: "transcription_no_model",
        regeneration: null,
        stalled: false,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      },
    });
    expect(await next()).toBe(": keepalive\n\n");
    live.waitingFor = null;
    expect(parse(await next()).data).toEqual({
      status: "transcribing",
      waitingFor: null,
      regeneration: null,
      stalled: false,
      worldStalled: false,
      recordingDoubt: null,
      audioKept: null,
    });
  });

  it("tells the page when Libby stops partway through, and when the run moves again", async () => {
    const { next } = await stream(PLAYER);
    expect(parse(await next()).data).toMatchObject({
      status: "transcribing",
      stalled: false,
      worldStalled: false,
      recordingDoubt: null,
      audioKept: null,
    });
    expect(await next()).toBe(": keepalive\n\n");
    live.stalled = true;
    expect(parse(await next())).toEqual({
      event: "status",
      data: {
        status: "transcribing",
        waitingFor: null,
        regeneration: null,
        stalled: true,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      },
    });
    expect(await next()).toBe(": keepalive\n\n");
    live.stalled = false;
    expect(parse(await next()).data).toMatchObject({
      status: "transcribing",
      stalled: false,
      worldStalled: false,
      recordingDoubt: null,
      audioKept: null,
    });
  });

  it("tells the page when Libby loses voice, and when she records again", async () => {
    live.status = "recording";
    const { next } = await stream(PLAYER);
    expect(parse(await next()).data).toMatchObject({
      status: "recording",
      recordingDoubt: null,
      audioKept: null,
    });
    expect(await next()).toBe(": keepalive\n\n");
    live.recordingDoubt = "voice_lost";
    expect(parse(await next()).data).toMatchObject({
      status: "recording",
      recordingDoubt: "voice_lost",
    });
    expect(await next()).toBe(": keepalive\n\n");
    live.recordingDoubt = null;
    expect(parse(await next()).data).toMatchObject({
      status: "recording",
      recordingDoubt: null,
      audioKept: null,
    });
  });

  it("tells the page when a finished session's world update stalls", async () => {
    live.status = "done";
    live.regeneration = {
      kind: "inference",
      step: "summarizing",
      startedAt: new Date(Date.UTC(2026, 0, 2)),
    };
    const { next } = await stream(PLAYER);
    expect(parse(await next()).data).toMatchObject({ status: "done", worldStalled: false });
    expect(await next()).toBe(": keepalive\n\n");
    live.regeneration = null;
    live.worldStalled = true;
    expect(parse(await next())).toEqual({
      event: "status",
      data: {
        status: "done",
        waitingFor: null,
        regeneration: null,
        stalled: false,
        worldStalled: true,
        recordingDoubt: null,
        audioKept: null,
      },
    });
  });

  it("follows a finished session's regeneration until it publishes", async () => {
    live.status = "done";
    live.regeneration = {
      kind: "inference",
      step: "summarizing",
      startedAt: new Date(Date.UTC(2026, 0, 2)),
    };
    live.waitingFor = "recaps_unreachable";
    const { next } = await stream(PLAYER);
    expect(parse(await next())).toEqual({
      event: "status",
      data: {
        status: "done",
        waitingFor: "recaps_unreachable",
        regeneration: {
          kind: "inference",
          step: "summarizing",
          startedAt: "2026-01-02T00:00:00.000Z",
        },
        stalled: false,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      },
    });
    expect(await next()).toBe(": keepalive\n\n");
    live.waitingFor = null;
    live.regeneration = null;
    expect(parse(await next())).toEqual({
      event: "status",
      data: {
        status: "done",
        waitingFor: null,
        regeneration: null,
        stalled: false,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      },
    });
    expect(parse(await next())).toEqual({ event: "complete", data: { status: "done" } });
    expect(await next()).toBe("<closed>");
  });

  it("reports the files without speech of a per-player upload, once each time they change", async () => {
    live.silent = silent(1);
    const { next } = await stream(PLAYER);
    const seen: unknown[] = [];
    for (let i = 0; i < 24; i++) {
      if (i === 12) live.silent = silent(2);
      const text = await next();
      if (text.includes("event: silent")) seen.push(parse(text));
    }
    live.silent = null;
    expect(seen).toEqual([
      { event: "silent", data: silent(1) },
      { event: "silent", data: silent(2) },
    ]);
  });

  it("reports a file found without speech just before the session finished", async () => {
    live.silent = { total: 3, players: [], nobody: false, tookTrialSlot: true };
    const { next } = await stream(PLAYER);
    const seen: string[] = [];
    for (let i = 0; i < 8; i++) {
      const text = await next();
      if (text === "<closed>") break;
      if (!text.startsWith("event:")) continue;
      seen.push(text.includes("event: silent") ? JSON.stringify(parse(text).data) : "");
      if (text.includes("event: status")) {
        live.silent = silent(1);
        live.status = "done";
      }
    }
    live.silent = null;
    expect(seen).toContain(JSON.stringify(silent(1)));
  });

  it("asks for them once when the session isn't a per-player upload", async () => {
    const { getSilentRecordings } = await import("@rainbot/db");
    vi.mocked(getSilentRecordings).mockClear();
    const { next } = await stream(PLAYER);
    for (let i = 0; i < 20; i++) await next();
    expect(getSilentRecordings).toHaveBeenCalledOnce();
  });

  it("ends at the first poll when the session is gone", async () => {
    live.status = null;
    const { next } = await stream(PLAYER);
    expect(parse(await next())).toEqual({ event: "complete", data: { status: null } });
    expect(await next()).toBe("<closed>");
  });
});

describe("GET transcript/events: cleanup", () => {
  it("stops polling when the client disconnects", async () => {
    const { next, controller } = await stream(PLAYER);
    await next();
    await next();
    const polls = vi.mocked(listTranscribedSegments).mock.calls.length;

    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(listTranscribedSegments).toHaveBeenCalledTimes(polls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops polling when the stream is cancelled", async () => {
    const { next, reader } = await stream(PLAYER);
    await next();
    const polls = vi.mocked(listTranscribedSegments).mock.calls.length;

    await reader.cancel();
    await vi.advanceTimersByTimeAsync(10_000);
    // At most the poll already waiting on its timer runs; nothing after it.
    expect(vi.mocked(listTranscribedSegments).mock.calls.length).toBeLessThanOrEqual(polls + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("disconnecting mid-wait raises no error on the closed stream", async () => {
    const { next, controller, reader } = await stream(PLAYER);
    await next();
    controller.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    // The stream was neither errored nor left open: reads end quietly or wait,
    // and cancelling it now is harmless.
    await expect(reader.cancel()).resolves.toBeUndefined();
  });
});
