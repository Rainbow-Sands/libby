import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiOutage, ResolvedAiModel } from "@rainbot/db";

// A transcription service that goes down and comes back, against the real
// worker, task and outage code. The database is an in-memory fake of the
// rows involved, pg-boss is a list of delayed jobs, the clock is fake, and
// the provider is a fake fetch that refuses connections until it is "up".

const state = vi.hoisted(() => ({
  outages: new Map<string, AiOutage>(),
  // segmentId -> its current job, as session_segments.transcription_job_id.
  segments: new Map<string, { jobId: string; status: string; error: string | null }>(),
  runWaitingSince: null as Date | null,
  runWaitingFor: null as string | null,
  queue: [] as { jobId: string; segmentId: string; runAt: number }[],
  waits: [] as { segmentId: string; delaySeconds: number }[],
}));

const provider = {
  id: "provider-1",
  name: "Home GPU",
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
  resolveAiModel: async (): Promise<ResolvedAiModel> => ({
    job: "transcription",
    provider,
    model: "whisper",
    reasoningEffort: null,
    source: "default",
  }),
  getAiBusy: async () => null,
  isAiBusyWait: (reason: string) => reason.endsWith("_busy"),
  getAiOutage: async (id: string, job: string) => {
    const outage = state.outages.get(`${id}:${job}`);
    return outage ? { ...outage } : null;
  },
  beginAiOutage: async (input: Omit<AiOutage, "probes" | "probeStartedAt" | "answeredAt">) => {
    const key = `${input.providerId}:${input.job}`;
    const existing = state.outages.get(key);
    if (existing && existing.baseUrl === input.baseUrl) {
      existing.answeredAt = null;
      return { began: false, outage: { ...existing } };
    }
    const outage = { ...input, probes: 0, probeStartedAt: null, answeredAt: null };
    state.outages.set(key, outage);
    return { began: true, outage: { ...outage } };
  },
  claimAiOutageProbe: async (
    id: string,
    job: string,
    probes: number,
    now: Date,
    nextProbeAt: Date,
  ) => {
    const outage = state.outages.get(`${id}:${job}`);
    if (!outage || outage.probes !== probes || outage.nextProbeAt > now) return false;
    Object.assign(outage, { probes: probes + 1, nextProbeAt, probeStartedAt: now });
    return true;
  },
  markAiOutageAnswered: async (id: string, job: string, now: Date) => {
    const outage = state.outages.get(`${id}:${job}`);
    if (outage) outage.answeredAt = now;
  },
  endAiOutage: async (id: string, job: string) => {
    const outage = state.outages.get(`${id}:${job}`);
    state.outages.delete(`${id}:${job}`);
    return outage?.startedAt ?? null;
  },
  claimSegmentForTranscription: async (
    jobId: string,
    runId: string,
    sessionId: string,
    segmentId: string,
  ) => {
    const segment = state.segments.get(segmentId);
    if (!segment || segment.jobId !== jobId || segment.status !== "pending") return null;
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
    Object.assign(segment, { jobId: nextJobId, error: message });
    const began = state.runWaitingSince === null;
    state.runWaitingSince ??= new Date();
    state.runWaitingFor = reason;
    state.waits.push({ segmentId, delaySeconds });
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
  interruptProcessingRunWait: async () => {
    state.runWaitingFor = null;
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
const {
  MAX_PROBE_SECONDS,
  OUTAGE_MAX_HOLD_SECONDS,
  PROBE_SETTLE_SECONDS,
  SLOW_HOLD_LIMIT,
  heldTooLong,
  slowHoldsInARow,
} = await import("./outage.ts");

const SEGMENTS = ["segment-a", "segment-b", "segment-c"];
const ENDPOINT = "http://gpu.local/v1/audio/transcriptions";
// "down": connections refused. "gateway": a proxy answers the probe's GET
// but the service behind it answers 502 to real requests. "up": all good.
let providerState: "down" | "gateway" | "up" = "down";
let probes: number[] = [];
let transcriptions = 0;
let warnings: ReturnType<typeof vi.spyOn>;
let logs: ReturnType<typeof vi.spyOn>;

function refused(): never {
  throw new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:8080"), {
      code: "ECONNREFUSED",
    }),
  });
}

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  expect(String(input)).toBe(ENDPOINT.replace("gpu.local", new URL(provider.baseUrl).host));
  if (providerState === "down") {
    if (!init?.method) probes.push(Date.now());
    refused();
  }
  if (!init?.method) {
    // The probe: a bodiless GET to the endpoint the clips use.
    probes.push(Date.now());
    return new Response("Method Not Allowed", { status: 405 });
  }
  if (providerState === "gateway") return new Response("Bad Gateway", { status: 502 });
  transcriptions++;
  return Response.json({ text: "Roll for initiative.", segments: [{ no_speech_prob: 0.01 }] });
}

// A test that runs out of time isn't stopped by vitest. Its jobs end with it all
// the same, or they would change the clock and the state of the next test.
let current = { over: false, jobs: new Set<Promise<void>>() };

async function runJob(job: { jobId: string; segmentId: string }): Promise<void> {
  const { jobs } = current;
  const running = transcribeOne(job.jobId, {
    jobId: job.jobId,
    runId: "run-1",
    sessionId: "session-1",
    segmentId: job.segmentId,
  });
  jobs.add(running);
  await running.finally(() => jobs.delete(running));
}

// Runs every queued job that is due by `until`, oldest first, moving the
// clock to each job's start time as pg-boss would.
async function runJobsUntil(until: number): Promise<void> {
  const test = current;
  while (true) {
    if (test.over) throw new Error("The test is over");
    state.queue.sort((a, b) => a.runAt - b.runAt);
    const job = state.queue[0];
    if (!job || job.runAt > until) break;
    state.queue.shift();
    if (job.runAt > Date.now()) vi.setSystemTime(job.runAt);
    await runJob(job);
  }
  vi.setSystemTime(Math.max(Date.now(), until));
}

const T0 = new Date("2026-12-18T20:00:00Z").getTime();

beforeEach(() => {
  current = { over: false, jobs: new Set() };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  logs = vi.spyOn(console, "log").mockImplementation(() => {});
  providerState = "down";
  probes = [];
  transcriptions = 0;
  state.outages.clear();
  state.segments.clear();
  state.queue = [];
  state.waits = [];
  state.runWaitingSince = null;
  state.runWaitingFor = null;
  for (const segmentId of SEGMENTS) {
    state.segments.set(segmentId, { jobId: `job-${segmentId}`, status: "pending", error: null });
    state.queue.push({ jobId: `job-${segmentId}`, segmentId, runAt: T0 });
  }
});

afterEach(async () => {
  current.over = true;
  await Promise.allSettled(current.jobs);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function outageLines(spy: ReturnType<typeof vi.spyOn>, text: string): string[] {
  return spy.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.includes(text));
}

describe("a transcription service outage", () => {
  it("holds the clips, probes once at a time with backoff, and resumes them when it answers", async () => {
    // The service is down when the session's clips arrive.
    await runJobsUntil(T0);
    expect([...state.segments.values()].every((segment) => segment.status === "pending")).toBe(
      true,
    );
    expect(state.runWaitingFor).toBe("transcription_unreachable");
    expect(state.outages.get("provider-1:transcription")).toMatchObject({
      baseUrl: "http://gpu.local/v1",
    });
    // Held until the first probe, 30 seconds out; no attempts are spent.
    expect(state.waits.map((wait) => wait.delaySeconds)).toEqual([30, 30, 30]);

    // Four hours down: every probe is one request, however many clips wait.
    await runJobsUntil(T0 + 4 * 60 * 60 * 1000);
    const gaps = probes.slice(1).map((at, index) => (at - probes[index]!) / 1000);
    expect(probes[0]).toBe(T0 + 30_000);
    expect(gaps.slice(0, 6)).toEqual([60, 120, 240, 480, 600, 600]);
    expect(Math.max(...gaps)).toBe(MAX_PROBE_SECONDS);
    expect(transcriptions).toBe(0);

    // Logged once when it began, not on every probe or every clip.
    expect(outageLines(warnings, "can't reach transcription provider")).toHaveLength(1);
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(String(warnings.mock.calls[0]![0])).toContain("ECONNREFUSED");

    // The service comes back. The next probe finds it, and every held clip
    // is transcribed within a few seconds of that probe.
    providerState = "up";
    const lastProbe = probes.at(-1)!;
    await runJobsUntil(lastProbe + (MAX_PROBE_SECONDS + PROBE_SETTLE_SECONDS + 1) * 1000);
    const recoveredAt = probes.at(-1)!;
    expect(recoveredAt).toBeGreaterThan(lastProbe);
    expect([...state.segments.values()].map((segment) => segment.status)).toEqual([
      "done",
      "done",
      "done",
    ]);
    expect(transcriptions).toBe(3);
    expect(state.outages.size).toBe(0);
    expect(state.runWaitingFor).toBeNull();
    expect(Date.now() - recoveredAt).toBeLessThanOrEqual((PROBE_SETTLE_SECONDS + 1) * 1000);

    // The recovery is logged once, with how long the service was down.
    const recovered = outageLines(logs, "answers again");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatch(/answers again after 4h( \d+m)?; resuming/);
    expect(warnings).toHaveBeenCalledTimes(1);
  });

  it("sends one probe when every held clip wakes at the same moment", async () => {
    await runJobsUntil(T0);
    vi.setSystemTime(T0 + 30_000);
    const due = state.queue.splice(0);
    expect(due).toHaveLength(3);

    await Promise.all(due.map(runJob));

    expect(probes).toHaveLength(1);
    // The two that lost the claim look again once the probe has answered.
    expect(
      state.waits
        .slice(3)
        .map((wait) => wait.delaySeconds)
        .toSorted(),
    ).toEqual([PROBE_SETTLE_SECONDS, PROBE_SETTLE_SECONDS, 60]);
  });

  it("gives up on the clips once they have been held for the upper bound", async () => {
    await runJobsUntil(T0 + OUTAGE_MAX_HOLD_SECONDS * 1000 - 60_000);
    expect([...state.segments.values()].every((segment) => segment.status === "pending")).toBe(
      true,
    );

    await runJobsUntil(T0 + (OUTAGE_MAX_HOLD_SECONDS + MAX_PROBE_SECONDS + 60) * 1000);
    const segments = [...state.segments.values()];
    expect(segments.map((segment) => segment.status)).toEqual(["failed", "failed", "failed"]);
    expect(segments[0]!.error).toContain(`couldn't reach provider "Home GPU" for 7d`);
    expect(state.queue).toHaveLength(0);
    // A week of probes at most every 10 minutes, and still one log line.
    expect(probes.length).toBeLessThanOrEqual(OUTAGE_MAX_HOLD_SECONDS / MAX_PROBE_SECONDS + 10);
    expect(warnings).toHaveBeenCalledTimes(1);
  });

  it("stays down when a gateway answers probes but not requests", async () => {
    await runJobsUntil(T0);
    providerState = "gateway";

    // A probe gets an answer, the clips try, get 502 and go back to waiting:
    // no new outage, no recovery, and the backoff and start are kept.
    await runJobsUntil(T0 + 2 * 60 * 60 * 1000);
    expect(state.outages.get("provider-1:transcription")).toMatchObject({
      startedAt: new Date(T0),
      answeredAt: null,
    });
    const gaps = probes.slice(1).map((at, index) => (at - probes[index]!) / 1000);
    expect(gaps.slice(0, 5)).toEqual([60, 120, 240, 480, 600]);
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(outageLines(logs, "answers again")).toHaveLength(0);
    expect([...state.segments.values()].every((segment) => segment.status === "pending")).toBe(
      true,
    );

    // So the week's bound still applies.
    await runJobsUntil(T0 + (OUTAGE_MAX_HOLD_SECONDS + MAX_PROBE_SECONDS + 60) * 1000);
    expect([...state.segments.values()].map((segment) => segment.status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    expect(warnings).toHaveBeenCalledTimes(1);
  });

  it("tries again at once when an admin moves the provider", async () => {
    await runJobsUntil(T0);
    expect(state.outages.size).toBe(1);

    providerState = "up";
    provider.baseUrl = "http://new-gpu.local/v1";
    try {
      await runJobsUntil(T0 + 31_000);
    } finally {
      provider.baseUrl = "http://gpu.local/v1";
    }

    expect(transcriptions).toBe(3);
    expect(probes).toHaveLength(0);
    expect(state.outages.size).toBe(0);
  });
});

describe("slowHoldsInARow", () => {
  it("keeps the count on a job's first delivery", () => {
    expect(slowHoldsInARow(undefined, 0)).toBe(0);
    expect(slowHoldsInARow(4, 0)).toBe(4);
  });

  it("drops it on a retry, which follows an ordinary failure", () => {
    expect(slowHoldsInARow(4, 1)).toBe(0);
    expect(slowHoldsInARow(2, 5, 3)).toBe(0);
  });

  it("keeps a used-up count on a retry, so the work keeps spending attempts", () => {
    expect(slowHoldsInARow(SLOW_HOLD_LIMIT, 1)).toBe(SLOW_HOLD_LIMIT);
    expect(slowHoldsInARow(3, 2, 3)).toBe(3);
  });
});

// The give-up clock: work fails only once it has been held (waiting_since,
// kept through ordinary failures) and the provider down or busy (its own
// period, which any answer ends) for longer than the bound. An old hold
// whose provider answered in between, so its period is fresh, keeps waiting.
function ago(seconds: number): Date {
  return new Date(Date.now() - seconds * 1000);
}

describe("heldTooLong", () => {
  const old = () => ago(OUTAGE_MAX_HOLD_SECONDS + 60);
  const fresh = () => ago(60);

  it("keeps an old hold waiting while the outage or busy period is fresh", () => {
    expect(heldTooLong(old(), fresh())).toBe(false);
  });

  it("keeps a fresh hold waiting through an old outage or busy period", () => {
    expect(heldTooLong(fresh(), old())).toBe(false);
  });

  it("gives up once both the hold and the period are past the bound", () => {
    expect(heldTooLong(old(), old())).toBe(true);
  });

  it("never gives up on work with no hold recorded", () => {
    expect(heldTooLong(null, old())).toBe(false);
  });
});
