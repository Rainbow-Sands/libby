import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiBusy, ResolvedAiModel } from "@rainbot/db";
import { AiConfigurationError } from "./errors.ts";

// Speaker detection held for a while, against the real detection, busy and
// outage code: the pre-checks before the recording is downloaded
// (diarizationModel), the busy turns, and the hold and give-up rules in
// detectSpeakersOne. The run row is an in-memory fake that keeps its wait the
// way markProcessingRunWaiting does (the first hold's time is kept), pg-boss
// is a list of delayed jobs (a job that throws is retried 5 seconds later),
// the clock is fake, and the diarization server answers every request the
// same way.

const state = vi.hoisted(() => ({
  busy: null as AiBusy | null,
  waitingFor: null as string | null,
  waitingSince: null as Date | null,
  failed: null as string | null,
  queue: [] as { jobId: string; slowHolds?: number; runAt: number }[],
  waitResults: [] as (string | null)[],
  // What the run was waiting for each time the recording was sent: a wait
  // cleared before the server answered would show here as null.
  waitingWhenSent: [] as (string | null)[],
  sinces: [] as number[],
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
  isAiBusyWait: (reason: string) => reason.endsWith("_busy"),
  resolveAiModel: async (): Promise<ResolvedAiModel> => ({
    job: "diarization",
    provider,
    model: "nemotron-3-diar",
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
  getSpeakerDetectionTarget: async (sessionId: string, runId: string) =>
    state.failed
      ? null
      : {
          sessionId,
          runId,
          campaignId: "campaign-1",
          startedAt: new Date(0),
          recordingObjectKey: "uploads/room.ogg",
          expectedSpeakers: null,
          waitingFor: state.waitingFor,
          waitingSince: state.waitingSince,
        },
  waitSpeakerDetection: async (
    job: { slowHolds?: number },
    jobId: string,
    reason: string,
    _message: string,
    delaySeconds: number,
  ) => {
    if (state.failed) return null;
    const began = state.waitingSince === null;
    state.waitingSince ??= new Date();
    state.waitingFor = reason;
    state.sinces.push(state.waitingSince.getTime());
    state.queue.push({
      jobId: `${jobId}+`,
      slowHolds: job.slowHolds,
      runAt: Date.now() + delaySeconds * 1000,
    });
    const result = began ? "began" : "continued";
    state.waitResults.push(result);
    return result;
  },
  clearProcessingRunWait: async () => {
    state.waitingFor = null;
    state.waitingSince = null;
  },
  // The reason goes; the hold's time stays (run-waiting.ts).
  interruptProcessingRunWait: async () => {
    if (state.waitingFor === null) return;
    state.waitingFor = null;
    state.interrupted.push({ waitingFor: null, since: state.waitingSince?.getTime() ?? null });
  },
  failSpeakerDetection: async (_sessionId: string, _runId: string, message: string) => {
    state.failed = message;
  },
}));
vi.mock("@rainbot/storage", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageMock,
  ArtifactIntegrityError: class ArtifactIntegrityError extends Error {},
  getAudioStorage: () => ({
    downloadFile: async (_key: string, target: string) => writeFile(target, "audio"),
  }),
}));
vi.mock("node:child_process", () => ({
  execFile: (...args: unknown[]) =>
    (args.at(-1) as (error: null, out: object) => void)(null, { stdout: "", stderr: "" }),
}));
vi.mock("./speaker-embedding.ts", () => ({}));
vi.mock("./notify.ts", () => ({ postSessionLink: vi.fn() }));

// How the server answers each recording sent to it.
let answer: "busy" | AiConfigurationError = "busy";
// Answers given first, before `answer` applies.
let script: ("busy" | 500)[] = [];
let requests = 0;

vi.mock("./diarization.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./diarization.ts")>();
  const busy = await import("./busy.ts");
  return {
    ...real,
    // The busy handling of the real requestDiarization, without the upload:
    // wait for a turn while the provider is busy, send, and hear the answer.
    requestDiarization: async (_wav: string, target: ResolvedAiModel) => {
      const held = await busy.checkBusy(target, "diarization_unreachable");
      const sentAt = new Date();
      requests++;
      state.waitingWhenSent.push(state.waitingFor);
      const next = script.shift() ?? answer;
      if (next === 500) {
        // An answer, so it ends the busy period; an ordinary retry.
        if (held) await busy.busyAnswered(target, "diarization", sentAt);
        throw new Error("Speaker detection server returned 500 for model nemotron-3-diar");
      }
      if (next !== "busy") throw next;
      const message = "Speaker detection server returned 429 for model nemotron-3-diar";
      const hold = await busy.providerRejected(target, "diarization_unreachable", message, {
        retryAfter: null,
        body: "",
        sentAt,
      });
      throw hold ?? new Error(message);
    },
  };
});

const { detectSpeakersOne, PROVIDER_WAIT_SECONDS } = await import("./session-worker.ts");
const { OUTAGE_MAX_HOLD_SECONDS } = await import("./outage.ts");

const T0 = new Date("2026-12-18T20:00:00Z").getTime();
const RETRY_SECONDS = 5;
const job = { sessionId: "session-1", runId: "run-1" };
let attemptsSpent = 0;
let warnings: ReturnType<typeof vi.spyOn>;

// Runs every queued job due by `until`, oldest first, moving the clock to
// each job's start as pg-boss would. A job that throws is retried later.
async function runJobsUntil(until: number): Promise<void> {
  while (true) {
    state.queue.sort((a, b) => a.runAt - b.runAt);
    const next = state.queue[0];
    if (!next || next.runAt > until) break;
    state.queue.shift();
    if (next.runAt > Date.now()) vi.setSystemTime(next.runAt);
    const payload = { ...job, ...(next.slowHolds ? { slowHolds: next.slowHolds } : {}) };
    try {
      await detectSpeakersOne(next.jobId, payload);
    } catch {
      attemptsSpent++;
      state.queue.push({ ...next, runAt: Date.now() + RETRY_SECONDS * 1000 });
    }
  }
  vi.setSystemTime(Math.max(Date.now(), until));
}

// The held job is lost (a worker died during the released attempt) and an
// admin restarts the stuck run from the failures page, which queues a new
// job under a new id and leaves the run's wait as it is (restartStuckRun).
function loseAndRestart(): void {
  expect(state.queue).toHaveLength(1);
  state.queue = [{ jobId: "restarted", runAt: Date.now() }];
}

const settingsWaitLogs = () =>
  warnings.mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes("is waiting for the AI settings"),
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  answer = "busy";
  script = [];
  requests = 0;
  attemptsSpent = 0;
  Object.assign(state, {
    busy: null,
    waitingFor: null,
    waitingSince: null,
    failed: null,
    queue: [{ jobId: "job-1", runAt: T0 }],
    waitResults: [],
    waitingWhenSent: [],
    sinces: [],
    interrupted: [],
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("speaker detection held for a while", () => {
  it("gives up on a provider answering 429 for a week, through a restart", async () => {
    await runJobsUntil(T0 + 3 * 24 * 60 * 60 * 1000);
    expect(state.failed).toBeNull();
    loseAndRestart();

    await runJobsUntil(T0 + OUTAGE_MAX_HOLD_SECONDS * 1000 - 60_000);
    expect(state.failed).toBeNull();
    // Released requests went out all week, each refused again.
    expect(requests).toBeGreaterThan(1000);
    // The hold that started with the second 429 kept its time through every
    // released request and the restart, so the give-up clock kept counting.
    expect(new Set(state.sinces).size).toBe(1);
    expect(state.sinces[0]).toBeLessThan(T0 + 60_000);
    // Only the lone first 429 spent an attempt; from then on every request
    // went out while the run was held.
    expect(attemptsSpent).toBe(1);
    expect(state.waitingWhenSent.slice(2).every((reason) => reason === "diarization_busy")).toBe(
      true,
    );

    await runJobsUntil(T0 + (OUTAGE_MAX_HOLD_SECONDS + 60 * 60) * 1000);
    expect(state.failed).toContain("too busy to take this for 7d");
    expect(state.queue).toEqual([]);
  }, 60_000);

  // Held for a busy server, then a released request gets a 500: pg-boss
  // retries it, spending an attempt, so the run must stop saying it is busy.
  // When the server turns busy again, the hold goes on with its first time.
  it("stops calling the run busy when a released request gets a 500, keeping the hold's time", async () => {
    script = ["busy", "busy", 500];
    await runJobsUntil(T0 + 10 * 60 * 1000);

    const firstHold = state.sinces[0]!;
    expect(firstHold).toBeLessThan(T0 + 60_000);
    expect(state.interrupted[0]).toEqual({ waitingFor: null, since: firstHold });
    // The request after the 500 went out with the run no longer held.
    const after500 = 3;
    expect(state.waitingWhenSent[after500]).toBeNull();
    // Busy again (a lone strike, then a hold), under the first hold's time.
    expect(state.waitingFor).toBe("diarization_busy");
    expect(new Set(state.sinces)).toEqual(new Set([firstHold]));
    expect(state.failed).toBeNull();
  });

  // A settings problem found only from the server's answer (401 or 403, a
  // route that does not exist, an answer without speakers): every check
  // downloads the recording and asks again. The wait stays in place across
  // those checks and a restart, so it is logged once and the session page
  // never stops showing it.
  it.each([
    new AiConfigurationError("diarization_refused", "401 Unauthorized", {
      provider: "llama-swap",
      model: "nemotron-3-diar",
    }),
    new AiConfigurationError("diarization_unsupported", "No speakers in the answer", {
      provider: "llama-swap",
      model: "nemotron-3-diar",
    }),
  ])("keeps a wait for $reason in place across checks", async (failure) => {
    answer = failure;
    await runJobsUntil(T0 + 30 * 60 * 1000);
    loseAndRestart();
    await runJobsUntil(T0 + 60 * 60 * 1000);

    expect(requests).toBeGreaterThanOrEqual((60 * 60) / PROVIDER_WAIT_SECONDS);
    expect(state.waitingWhenSent.slice(1).every((reason) => reason === failure.reason)).toBe(true);
    expect(state.waitResults[0]).toBe("began");
    expect(state.waitResults.slice(1).every((result) => result === "continued")).toBe(true);
    expect(settingsWaitLogs()).toHaveLength(1);
    expect(new Set(state.sinces).size).toBe(1);
    expect(attemptsSpent).toBe(0);
    expect(state.failed).toBeNull();
  });
});
