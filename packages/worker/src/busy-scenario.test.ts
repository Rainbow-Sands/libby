import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiBusy, ResolvedAiModel } from "@rainbot/db";

// A transcription server at its concurrency limit, answering 429 for a while
// and then taking requests again, against the real worker, task and busy
// code. The database is an in-memory fake of the rows involved, pg-boss is a
// list of delayed jobs (a job that throws is retried 5 seconds later and
// spends an attempt), the clock is fake, and the server is a fake fetch.

const state = vi.hoisted(() => ({
  busy: null as AiBusy | null,
  // `held`: waiting again under a delayed job, as waitSegmentTranscription
  // leaves a clip (pending, with the hold's message).
  segments: new Map<
    string,
    { jobId: string; status: string; error: string | null; held?: boolean }
  >(),
  runWaitingSince: null as Date | null,
  runWaitingFor: null as string | null,
  queue: [] as { jobId: string; segmentId: string; runAt: number }[],
  waits: [] as { segmentId: string; reason: string; delaySeconds: number; since: number }[],
  // The run's wait right after each ordinary failure ended it.
  interrupted: [] as { waitingFor: string | null; since: number | null }[],
}));

const provider = {
  id: "provider-1",
  name: "llama-swap",
  kind: "openai-compatible" as const,
  baseUrl: "http://gpu.local/v1",
  apiKey: null,
  updatedAt: new Date(0),
};

vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  claimInference: async () => true,
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  JOB_QUEUES: {},
  aiRequestTimeoutSeconds: () => 1800,
  transcriptionTimeoutSeconds: () => 1800,
  isAiBusyWait: (reason: string) => reason.endsWith("_busy"),
  resolveAiModel: async (): Promise<ResolvedAiModel> => ({
    job: "transcription",
    provider,
    model: "whisper",
    reasoningEffort: null,
    source: "default",
  }),
  getAiOutage: async () => null,
  getAiBusy: async () => (state.busy ? { ...state.busy } : null),
  updateAiBusy: async <T>(
    _id: string,
    _job: string,
    change: (current: AiBusy | null) => { next: AiBusy | null; result: T },
  ) => {
    const { next, result } = change(state.busy ? { ...state.busy } : null);
    state.busy = next;
    return result;
  },
  claimSegmentForTranscription: async (
    jobId: string,
    runId: string,
    sessionId: string,
    segmentId: string,
  ) => {
    const segment = state.segments.get(segmentId);
    if (!segment || segment.jobId !== jobId || segment.status !== "pending") return null;
    segment.held = false;
    return {
      jobId,
      runId,
      sessionId,
      segmentId,
      campaignId: "campaign-1",
      audioObjectKey: `${segmentId}.ogg`,
      timestamp: "2026-12-18T00:00:00.000Z",
      userId: "user-1",
      runWaiting: state.runWaitingSince !== null,
      runWaitingSince: state.runWaitingSince,
    };
  },
  waitSegmentTranscription: async (
    jobId: string,
    _runId: string,
    _sessionId: string,
    segmentId: string,
    reason: string,
    message: string,
    delaySeconds: number,
  ) => {
    const segment = state.segments.get(segmentId)!;
    if (segment.jobId !== jobId) return null;
    const nextJobId = `${jobId}+`;
    Object.assign(segment, { jobId: nextJobId, error: message, held: true });
    const began = state.runWaitingSince === null;
    state.runWaitingSince ??= new Date();
    state.runWaitingFor = reason;
    state.waits.push({ segmentId, reason, delaySeconds, since: state.runWaitingSince.getTime() });
    state.queue.push({ jobId: nextJobId, segmentId, runAt: Date.now() + delaySeconds * 1000 });
    return began ? "began" : "continued";
  },
  completeSegmentTranscription: async (_jobId: string, _run: string, _s: string, id: string) => {
    state.segments.get(id)!.status = "done";
  },
  failSegmentTranscription: async (
    _jobId: string,
    _run: string,
    _s: string,
    id: string,
    error: string,
  ) => {
    Object.assign(state.segments.get(id)!, { status: "failed", error });
  },
  clearProcessingRunWait: async () => {
    state.runWaitingSince = null;
    state.runWaitingFor = null;
  },
  // The reason goes; the hold's time stays (run-waiting.ts).
  // Not while another clip of the run is still held.
  interruptProcessingRunWait: async (_runId: string, _message: string, segmentId: string) => {
    if (state.runWaitingFor === null) return;
    if ([...state.segments].some(([id, segment]) => id !== segmentId && segment.held)) return;
    state.runWaitingFor = null;
    state.interrupted.push({
      waitingFor: state.runWaitingFor,
      since: state.runWaitingSince?.getTime() ?? null,
    });
  },
}));
vi.mock("@rainbot/storage", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageMock,
  ArtifactIntegrityError: class ArtifactIntegrityError extends Error {},
  getAudioStorage: () => ({
    downloadFile: async (_key: string, target: string) => writeFile(target, "audio"),
  }),
}));
vi.mock("./notify.ts", () => ({ postSessionLink: vi.fn() }));

const { transcribeOne } = await import("./session-worker.ts");
const { BUSY_RELEASE_SPACING_SECONDS, MAX_BUSY_HOLD_SECONDS } = await import("./busy.ts");
const { OUTAGE_MAX_HOLD_SECONDS } = await import("./outage.ts");

const SEGMENTS = Array.from({ length: 8 }, (_, index) => `segment-${index}`);
const T0 = new Date("2026-12-18T20:00:00Z").getTime();
// pg-boss's first retry of a job that threw.
const RETRY_SECONDS = 5;

// How many more requests the server refuses, and its Retry-After, if any.
let refusals = 0;
let retryAfter: string | null = null;
let requests: { at: number; status: number }[] = [];
let attemptsSpent = 0;
let warnings: ReturnType<typeof vi.spyOn>;
let logs: ReturnType<typeof vi.spyOn>;

// Statuses the server answers with first, before `refusals` applies.
let script: number[] = [];

async function fakeFetch(): Promise<Response> {
  const scripted = script.shift();
  if (scripted === 500) {
    requests.push({ at: Date.now(), status: 500 });
    return new Response("upstream model crashed", { status: 500 });
  }
  if (scripted === 429) refusals++;
  if (refusals > 0) {
    refusals--;
    requests.push({ at: Date.now(), status: 429 });
    return new Response('{"error":{"message":"Too many concurrent requests"}}', {
      status: 429,
      statusText: "Too Many Requests",
      headers: retryAfter ? { "retry-after": retryAfter } : {},
    });
  }
  requests.push({ at: Date.now(), status: 200 });
  return Response.json({ text: "Roll for initiative.", segments: [{ no_speech_prob: 0.01 }] });
}

// Runs every queued job due by `until`, oldest first, moving the clock to
// each job's start as pg-boss would. A job that throws is retried later.
async function runJobsUntil(until: number): Promise<void> {
  while (true) {
    state.queue.sort((a, b) => a.runAt - b.runAt);
    const job = state.queue[0];
    if (!job || job.runAt > until) break;
    state.queue.shift();
    if (job.runAt > Date.now()) vi.setSystemTime(job.runAt);
    const payload = {
      jobId: job.jobId,
      runId: "run-1",
      sessionId: "session-1",
      segmentId: job.segmentId,
    };
    try {
      await transcribeOne(job.jobId, payload);
    } catch {
      attemptsSpent++;
      state.queue.push({ ...job, runAt: Date.now() + RETRY_SECONDS * 1000 });
    }
  }
  vi.setSystemTime(Math.max(Date.now(), until));
}

function lines(spy: ReturnType<typeof vi.spyOn>, text: string): string[] {
  return spy.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.includes(text));
}

const statuses = () => [...state.segments.values()].map((segment) => segment.status);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  logs = vi.spyOn(console, "log").mockImplementation(() => {});
  refusals = 0;
  script = [];
  retryAfter = null;
  requests = [];
  attemptsSpent = 0;
  state.busy = null;
  state.segments.clear();
  state.queue = [];
  state.waits = [];
  state.interrupted = [];
  state.runWaitingSince = null;
  state.runWaitingFor = null;
  for (const segmentId of SEGMENTS) {
    state.segments.set(segmentId, { jobId: `job-${segmentId}`, status: "pending", error: null });
    state.queue.push({ jobId: `job-${segmentId}`, segmentId, runAt: T0 });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a busy transcription server", () => {
  it("holds the clips without spending attempts, and resumes them one at a time", async () => {
    // The server refuses the next six requests, then has room.
    refusals = 6;
    await runJobsUntil(T0 + 60 * 60 * 1000);

    expect(statuses()).toEqual(SEGMENTS.map(() => "done"));
    // Only the lone first 429 was an ordinary retry; everything after it was
    // held without spending an attempt.
    expect(attemptsSpent).toBe(1);
    expect(state.waits.length).toBeGreaterThan(SEGMENTS.length);
    expect(state.waits.every((wait) => wait.reason === "transcription_busy")).toBe(true);
    // Six refusals, eight transcriptions: held clips did not hammer the server.
    expect(requests.filter((request) => request.status === 429)).toHaveLength(6);
    expect(requests.filter((request) => request.status === 200)).toHaveLength(SEGMENTS.length);

    // While busy, held work went through at most one request per turn, and
    // when it had room the held clips came back staggered, not all at once.
    const held = requests.slice(2);
    const gaps = held.slice(1).map((request, index) => (request.at - held[index]!.at) / 1000);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(BUSY_RELEASE_SPACING_SECONDS);
    // Backoff stays short: no hold longer than three minutes.
    expect(Math.max(...gaps)).toBeLessThanOrEqual(
      MAX_BUSY_HOLD_SECONDS + BUSY_RELEASE_SPACING_SECONDS,
    );

    // The busy period is logged once when it begins and once when it ends,
    // and the lone first 429's spent attempt once.
    expect(lines(warnings, "is busy")).toHaveLength(1);
    expect(lines(warnings, "transcription attempt 1 failed (status 429)")).toHaveLength(1);
    expect(warnings).toHaveBeenCalledTimes(2);
    const ended = lines(logs, "has room again");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatch(/after being busy for \d+(s|m)/);
    expect(state.busy).toBeNull();
    expect(state.runWaitingFor).toBeNull();
  });

  it("holds from the first 429 when the server says when to come back", async () => {
    refusals = 1;
    retryAfter = "20";
    await runJobsUntil(T0);
    expect(attemptsSpent).toBe(0);
    expect(state.waits.map((wait) => wait.delaySeconds)).toEqual(
      SEGMENTS.map((_, index) => 20 + index * BUSY_RELEASE_SPACING_SECONDS),
    );

    await runJobsUntil(T0 + 10 * 60 * 1000);
    expect(statuses()).toEqual(SEGMENTS.map(() => "done"));
    expect(attemptsSpent).toBe(0);
    // Nothing went before Retry-After.
    expect(requests[1]!.at).toBe(T0 + 20_000);
    expect(state.busy).toBeNull();
  });

  // Held for a busy server, then the server answers 500 to everything for a
  // while: the clips are spending attempts now, so the run must stop saying
  // it is busy. Not at the first 500, while other clips are still held, but
  // once the last held clip has failed too. The hold's time stays, so when
  // the server turns busy again the give-up clock goes on from the first
  // hold; a clip that transcribes clears it all.
  it("stops calling the run busy once its held clips fail with 500s, keeping the hold's time", async () => {
    script = [429, 429, ...Array.from({ length: 100 }, () => 500), 429, 429];
    await runJobsUntil(T0 + 60 * 60 * 1000);

    expect(statuses()).toEqual(SEGMENTS.map(() => "done"));
    const firstHold = state.waits[0]!.since;
    expect(firstHold).toBeLessThan(T0 + 60_000);
    // Ended once, with no clip held any more, keeping its time.
    expect(state.interrupted).toEqual([{ waitingFor: null, since: firstHold }]);
    // Held again by the later 429s, under the same hold.
    const heldAgain = state.waits.filter((wait) => wait.since === firstHold);
    expect(heldAgain.length).toBeGreaterThan(SEGMENTS.length);
    expect(state.waits.every((wait) => wait.since === firstHold)).toBe(true);
    expect(state.runWaitingFor).toBeNull();
    expect(state.runWaitingSince).toBeNull();
  });

  it("gives up on the clips once the server has been busy for the upper bound", async () => {
    refusals = Number.POSITIVE_INFINITY;
    await runJobsUntil(T0 + OUTAGE_MAX_HOLD_SECONDS * 1000 - 60_000);
    expect(statuses().every((status) => status === "pending")).toBe(true);

    await runJobsUntil(T0 + (OUTAGE_MAX_HOLD_SECONDS + 60 * 60) * 1000);
    expect(statuses()).toEqual(SEGMENTS.map(() => "failed"));
    expect(state.segments.get("segment-0")!.error).toContain("too busy to take this for 7d");
    // The busy period, and the lone first 429's spent attempt.
    expect(lines(warnings, "transcription attempt 1 failed (status 429)")).toHaveLength(1);
    expect(warnings).toHaveBeenCalledTimes(2);
    // A week of three-minute holds is a lot of simulated wake-ups.
  }, 60_000);
});
