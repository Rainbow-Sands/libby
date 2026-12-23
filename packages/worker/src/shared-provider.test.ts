import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiBusy, AiOutage, ResolvedAiModel } from "@rainbot/db";
import { AiServiceUnavailableError } from "./errors.ts";

// Transcription, recaps and speaker detection on one provider. Their requests go to different
// endpoints, so an outage or busy period of one must never hold, probe for,
// resume or name the other. The database is an in-memory fake keyed by
// exactly the arguments the code passes, so an outage or busy row looked up by
// provider alone is shared between the jobs, as it would be in Postgres.

const state = vi.hoisted(() => ({
  outages: new Map<string, AiOutage>(),
  busy: new Map<string, AiBusy>(),
}));

vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  claimInference: async () => true,
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  isAiBusyWait: (reason: string) => reason.endsWith("_busy"),
  getAiOutage: async (id: string, job?: string) => {
    const outage = state.outages.get(`${id}:${job}`);
    return outage ? { ...outage } : null;
  },
  beginAiOutage: async (input: Omit<AiOutage, "probes" | "probeStartedAt" | "answeredAt">) => {
    const key = `${input.providerId}:${input.job}`;
    const existing = state.outages.get(key);
    if (existing) {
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
  endAiOutage: async (id: string, job?: string) => {
    const outage = state.outages.get(`${id}:${job}`);
    state.outages.delete(`${id}:${job}`);
    return outage?.startedAt ?? null;
  },
  getAiBusy: async (id: string, job?: string) => {
    const busy = state.busy.get(`${id}:${job}`);
    return busy ? { ...busy } : null;
  },
  updateAiBusy: async <T>(
    id: string,
    job: string,
    change: (current: AiBusy | null) => { next: AiBusy | null; result: T },
  ) => {
    const key = `${id}:${job}`;
    const current = state.busy.get(key);
    const { next, result } = change(current ? { ...current } : null);
    if (next) state.busy.set(key, next);
    else state.busy.delete(key);
    return result;
  },
}));

const { aiServiceAnswered, checkAiService, holdForOutage, unreachable } =
  await import("./outage.ts");
const { busyAnswered, checkBusy, providerRejected } = await import("./busy.ts");

const provider = {
  id: "provider-1",
  name: "Home GPU",
  kind: "openai-compatible" as const,
  baseUrl: "http://gpu.local/v1",
  apiKey: null,
  updatedAt: new Date(0),
};
const transcription: ResolvedAiModel = {
  job: "transcription",
  provider,
  model: "whisper",
  reasoningEffort: null,
  source: "default",
};
const recaps: ResolvedAiModel = { ...transcription, job: "recaps", model: "qwen" };
const diarization: ResolvedAiModel = { ...transcription, job: "diarization", model: "diar" };
const TRANSCRIPTION_URL = "http://gpu.local/v1/audio/transcriptions";
const CHAT_URL = "http://gpu.local/v1/chat/completions";
const TRANSCRIPTION_ERROR = `Couldn't reach the transcription server at ${TRANSCRIPTION_URL} for model whisper: connect ECONNREFUSED`;
const RECAPS_ERROR = "Couldn't reach Home GPU / qwen (502): Bad Gateway";
const DIARIZATION_URL = "http://gpu.local/v1/batches/transcriptions";
const DIARIZATION_ERROR = `Couldn't reach the speaker detection server at ${DIARIZATION_URL}: connect ECONNREFUSED`;

async function failed(promise: Promise<unknown>): Promise<AiServiceUnavailableError> {
  const failure = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(AiServiceUnavailableError);
  return failure as AiServiceUnavailableError;
}

let fetchMock: ReturnType<typeof vi.fn>;
let warnings: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T20:00:00Z"));
  state.outages.clear();
  state.busy.clear();
  // Chat completions answer; the transcription endpoint's gateway is down.
  fetchMock = vi.fn(
    async (url: string) => new Response(null, { status: url === CHAT_URL ? 200 : 503 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("jobs on one provider", () => {
  it("does not hold recaps for a transcription outage", async () => {
    await holdForOutage(
      unreachable("transcription_unreachable", transcription, TRANSCRIPTION_ERROR, null),
    );

    expect(await checkAiService(recaps, "recaps_unreachable")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives each held job its own error and logs each outage with its job", async () => {
    await holdForOutage(
      unreachable("transcription_unreachable", transcription, TRANSCRIPTION_ERROR, null),
    );
    await holdForOutage(unreachable("recaps_unreachable", recaps, RECAPS_ERROR, null));

    // Each job's outage began once and was logged naming its job.
    expect(warnings).toHaveBeenCalledTimes(2);
    expect(String(warnings.mock.calls[0]![0])).toContain("can't reach transcription provider");
    expect(String(warnings.mock.calls[1]![0])).toContain("can't reach recaps provider");
    expect(String(warnings.mock.calls[1]![0])).toContain(RECAPS_ERROR);

    vi.advanceTimersByTime(10_000);
    const recapHold = await failed(checkAiService(recaps, "recaps_unreachable"));
    expect(recapHold).toMatchObject({ reason: "recaps_unreachable", message: RECAPS_ERROR });
    const clipHold = await failed(checkAiService(transcription, "transcription_unreachable"));
    expect(clipHold).toMatchObject({
      reason: "transcription_unreachable",
      message: TRANSCRIPTION_ERROR,
    });
  });

  it("probes each job's own endpoint, and a recaps answer does not resume transcription", async () => {
    await holdForOutage(
      unreachable("transcription_unreachable", transcription, TRANSCRIPTION_ERROR, null),
    );
    await holdForOutage(unreachable("recaps_unreachable", recaps, RECAPS_ERROR, null));
    vi.advanceTimersByTime(31_000);

    // The recaps probe asks chat completions, which answers.
    expect(await checkAiService(recaps, "recaps_unreachable")).toBe(true);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([CHAT_URL]);

    // Transcription's probe is its own, and its endpoint is still down.
    const clipHold = await failed(checkAiService(transcription, "transcription_unreachable"));
    expect(clipHold).toMatchObject({
      reason: "transcription_unreachable",
      message: TRANSCRIPTION_ERROR,
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([CHAT_URL, TRANSCRIPTION_URL]);

    // A recap request answering ends the recaps outage only.
    await aiServiceAnswered(recaps, "recaps");
    expect(await checkAiService(recaps, "recaps_unreachable")).toBe(false);
    vi.advanceTimersByTime(20_000);
    await failed(checkAiService(transcription, "transcription_unreachable"));
  });

  it("does not hold recaps for a transcription server that keeps answering 429", async () => {
    const message = "Transcription server returned 429 Too Many Requests for model whisper";
    for (let i = 0; i < 2; i++) {
      await providerRejected(transcription, "transcription_unreachable", message, {
        retryAfter: null,
        body: null,
      });
    }
    await failed(checkBusy(transcription, "transcription_unreachable"));

    // Recaps have no busy period of their own.
    expect(await checkBusy(recaps, "recaps_unreachable")).toBe(false);

    // Nor does a recap answer end transcription's busy period.
    await busyAnswered(recaps, "recaps", new Date());
    vi.advanceTimersByTime(1_000);
    const clipHold = await failed(checkBusy(transcription, "transcription_unreachable"));
    expect(clipHold).toMatchObject({ reason: "transcription_busy", message });
  });

  it("does not hold transcription for a recaps provider that keeps answering 429", async () => {
    const message = "Home GPU / qwen is busy (429): Too Many Requests";
    for (let i = 0; i < 2; i++) {
      await providerRejected(recaps, "recaps_unreachable", message, {
        retryAfter: null,
        body: null,
      });
    }

    expect(await checkBusy(transcription, "transcription_unreachable")).toBe(false);
    const recapHold = await failed(checkBusy(recaps, "recaps_unreachable"));
    expect(recapHold).toMatchObject({ reason: "recaps_busy", message });
  });

  it("keeps speaker detection's outage apart from transcription's and recaps'", async () => {
    await holdForOutage(
      unreachable("diarization_unreachable", diarization, DIARIZATION_ERROR, null),
    );

    expect(await checkAiService(recaps, "recaps_unreachable")).toBe(false);
    expect(await checkAiService(transcription, "transcription_unreachable")).toBe(false);
    expect(String(warnings.mock.calls[0]![0])).toContain("can't reach diarization provider");

    await holdForOutage(
      unreachable("transcription_unreachable", transcription, TRANSCRIPTION_ERROR, null),
    );
    vi.advanceTimersByTime(10_000);
    const hold = await failed(checkAiService(diarization, "diarization_unreachable"));
    expect(hold).toMatchObject({ reason: "diarization_unreachable", message: DIARIZATION_ERROR });

    // Speaker detection probes its own endpoint, and ending its outage
    // leaves transcription's.
    vi.advanceTimersByTime(21_000);
    await failed(checkAiService(diarization, "diarization_unreachable"));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([DIARIZATION_URL]);
    await aiServiceAnswered(diarization, "diarization");
    expect(await checkAiService(diarization, "diarization_unreachable")).toBe(false);
    await failed(checkAiService(transcription, "transcription_unreachable"));
  });

  it("keeps speaker detection's busy period apart from recaps'", async () => {
    const message = "Speaker detection server returned 429 Too Many Requests";
    for (let i = 0; i < 2; i++) {
      await providerRejected(diarization, "diarization_unreachable", message, {
        retryAfter: null,
        body: null,
      });
    }

    expect(await checkBusy(recaps, "recaps_unreachable")).toBe(false);
    expect(await checkBusy(transcription, "transcription_unreachable")).toBe(false);
    await busyAnswered(recaps, "recaps", new Date());
    vi.advanceTimersByTime(1_000);
    const hold = await failed(checkBusy(diarization, "diarization_unreachable"));
    expect(hold).toMatchObject({ reason: "diarization_busy", message });
  });
});
