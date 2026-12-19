import { describe, expect, it } from "vitest";
import type { AiAssignment, AiBusySummary, AiOutageSummary, AiSettingsWait } from "@rainbot/db";
import { describeAiBusy, describeAiOutages, describeAiSlow } from "./ai-outages.ts";

const GPU = "11111111-1111-4111-8111-111111111111";
const CLOUD = "22222222-2222-4222-8222-222222222222";
const HARBOUR = "33333333-3333-4333-8333-333333333333";
const MARSH = "44444444-4444-4444-8444-444444444444";
const startedAt = new Date("2026-12-18T20:00:00Z");
const nextProbeAt = new Date("2026-12-18T20:08:00Z");

function outage(providerId: string, fields: Partial<AiOutageSummary> = {}): AiOutageSummary {
  return {
    providerId,
    job: "recaps",
    providerName: providerId === GPU ? "Home GPU" : "Cloud",
    baseUrl: "http://gpu.local/v1",
    error: "connect ECONNREFUSED",
    startedAt,
    probes: 3,
    nextProbeAt,
    probeStartedAt: null,
    answeredAt: null,
    ...fields,
  };
}

function assign(job: AiAssignment["job"], providerId: string, campaignId: string | null = null) {
  return {
    campaignId,
    campaignName: null,
    job,
    providerId,
    providerName: "",
    providerKind: "openai-compatible",
    model: "m",
    reasoningEffort: null,
    updatedAt: startedAt,
  } satisfies AiAssignment;
}

function wait(reason: AiSettingsWait["reason"], campaignId = HARBOUR): AiSettingsWait {
  return {
    stage: "run",
    sessionId: crypto.randomUUID(),
    sessionTitle: null,
    sessionNumber: 1,
    sessionStatus: "transcribing",
    sessionStartedAt: startedAt,
    campaignId,
    campaignName: "",
    reason,
    cause: reason.endsWith("_unreachable")
      ? "outage"
      : reason.endsWith("_busy")
        ? "busy"
        : "settings",
    detail: null,
    since: startedAt,
  };
}

describe("describeAiOutages", () => {
  it("counts the sessions each job holds and says when held work checks next", () => {
    const [view] = describeAiOutages(
      [outage(GPU, { job: "transcription" })],
      [assign("transcription", GPU), assign("recaps", GPU), assign("chat", GPU)],
      [
        wait("transcription_unreachable"),
        wait("transcription_unreachable", MARSH),
        wait("recaps_no_model"),
      ],
    );

    expect(view).toMatchObject({
      providerName: "Home GPU",
      job: "transcription",
      startedAt,
      nextCheck: { kind: "at", at: nextProbeAt },
      held: [{ job: "transcription", sessions: 2 }],
    });
  });

  it("counts under each job's outage only the work held for that job", () => {
    const views = describeAiOutages(
      [
        outage(GPU, { job: "transcription", error: "transcription refused" }),
        outage(GPU, { job: "recaps", error: "recaps 502", answeredAt: nextProbeAt }),
      ],
      [assign("transcription", GPU), assign("recaps", GPU)],
      [wait("transcription_unreachable"), wait("transcription_unreachable", MARSH)],
    );

    expect(views).toMatchObject([
      {
        job: "transcription",
        error: "transcription refused",
        nextCheck: { kind: "at", at: nextProbeAt },
        held: [{ job: "transcription", sessions: 2 }],
      },
      {
        job: "recaps",
        error: "recaps 502",
        nextCheck: { kind: "answered" },
        held: [{ job: "recaps", sessions: 0 }],
      },
    ]);
  });

  it("puts a held session under the provider its campaign's job goes to", () => {
    const views = describeAiOutages(
      [outage(GPU), outage(CLOUD)],
      [assign("recaps", GPU), assign("recaps", CLOUD, MARSH)],
      [wait("recaps_unreachable"), wait("recaps_unreachable", MARSH)],
    );

    expect(views.map((view) => view.held)).toEqual([
      [{ job: "recaps", sessions: 1 }],
      [{ job: "recaps", sessions: 1 }],
    ]);
  });

  it("has no timed check while nothing is held, since only held work probes", () => {
    const [view] = describeAiOutages([outage(GPU)], [assign("transcription", GPU)], []);

    expect(view?.nextCheck).toEqual({ kind: "on-demand" });
  });

  it("says when a check got an answer and held work is trying again", () => {
    const [view] = describeAiOutages(
      [outage(GPU, { job: "transcription", answeredAt: nextProbeAt })],
      [assign("transcription", GPU)],
      [wait("transcription_unreachable")],
    );

    expect(view?.nextCheck).toEqual({ kind: "answered" });
  });

  it("holds nothing for a provider only Ask Libby uses", () => {
    const [view] = describeAiOutages([outage(GPU)], [assign("chat", GPU)], []);

    expect(view?.held).toEqual([]);
  });

  it("counts uploads held for speaker detection under their own job's outage", () => {
    const views = describeAiOutages(
      [outage(GPU), outage(GPU, { job: "diarization" })],
      [assign("diarization", GPU), assign("recaps", GPU)],
      [
        wait("diarization_unreachable"),
        wait("diarization_unreachable", MARSH),
        wait("recaps_unreachable"),
      ],
    );
    expect(views.map((view) => view.held)).toEqual([
      [{ job: "recaps", sessions: 1 }],
      [{ job: "diarization", sessions: 2 }],
    ]);
  });
});

describe("describeAiBusy", () => {
  const now = new Date("2026-12-18T20:30:00Z");
  const busy: AiBusySummary = {
    providerId: GPU,
    job: "recaps",
    providerName: "Home GPU",
    baseUrl: "http://gpu.local/v1",
    error: "429 Too Many Requests",
    strikes: 2,
    holds: 1,
    lastRejectedAt: new Date("2026-12-18T20:29:00Z"),
    heldSince: new Date("2026-12-18T20:10:00Z"),
    busyUntil: new Date("2026-12-18T20:31:00Z"),
    releaseAt: null,
    queuedUntil: null,
    holding: true,
  };

  it("gives one entry per busy provider and job, each with its own held sessions", () => {
    const views = describeAiBusy(
      [
        busy,
        { ...busy, job: "diarization" },
        // A single strike holds nothing and isn't listed.
        { ...busy, providerId: CLOUD, heldSince: null, busyUntil: null, holding: false },
        // Nor is a busy period whose held work has all resumed.
        { ...busy, providerId: CLOUD, job: "transcription", holding: false },
      ],
      [assign("diarization", GPU), assign("recaps", GPU)],
      [
        wait("diarization_busy"),
        wait("recaps_busy"),
        wait("recaps_busy"),
        wait("recaps_unreachable"),
      ],
      now,
    );
    expect(views).toEqual([
      expect.objectContaining({
        providerId: GPU,
        job: "recaps",
        since: busy.heldSince,
        nextRequestAt: busy.busyUntil,
        held: [{ job: "recaps", sessions: 2 }],
      }),
      expect.objectContaining({
        providerId: GPU,
        job: "diarization",
        held: [{ job: "diarization", sessions: 1 }],
      }),
    ]);
  });
});

describe("describeAiSlow", () => {
  const now = new Date("2026-12-18T21:00:00Z");
  function slow(campaignId: string, fields: Partial<AiSettingsWait> = {}): AiSettingsWait {
    return { ...wait("recaps_busy", campaignId), cause: "slow", resendAt: null, ...fields };
  }

  it("gives one entry per provider and job, since its oldest hold, with the next resend", () => {
    const soon = new Date("2026-12-18T21:01:00Z");
    const later = new Date("2026-12-18T21:02:00Z");
    const views = describeAiSlow(
      [
        { ...assign("recaps", GPU), providerName: "Home GPU" },
        { ...assign("recaps", CLOUD, MARSH), providerName: "Cloud" },
      ],
      [
        slow(HARBOUR, { resendAt: later, detail: "older" }),
        slow(HARBOUR, {
          resendAt: soon,
          since: new Date("2026-12-18T20:30:00Z"),
          detail: "no answer within 30 minutes",
        }),
        // Being sent now: no resend time of its own.
        slow(HARBOUR, { since: new Date("2026-12-18T19:00:00Z"), detail: "oldest" }),
        slow(MARSH, { resendAt: soon }),
        // A busy hold is the busy provider's, never a slow one's.
        wait("recaps_busy"),
      ],
      now,
    );
    expect(views).toEqual([
      {
        providerId: GPU,
        providerName: "Home GPU",
        job: "recaps",
        since: new Date("2026-12-18T19:00:00Z"),
        resendAt: soon,
        sessions: 3,
        error: "no answer within 30 minutes",
      },
      expect.objectContaining({ providerId: CLOUD, providerName: "Cloud", sessions: 1 }),
    ]);
  });

  it("has no resend time while all its held work is being sent", () => {
    const [view] = describeAiSlow([assign("recaps", GPU)], [slow(HARBOUR)], now);
    expect(view!.resendAt).toBeNull();
  });

  it("is never counted under a busy provider", () => {
    const busy = {
      providerId: GPU,
      job: "recaps",
      providerName: "Home GPU",
      baseUrl: "http://gpu.local/v1",
      error: "429",
      strikes: 2,
      holds: 1,
      lastRejectedAt: now,
      heldSince: now,
      busyUntil: null,
      releaseAt: null,
      queuedUntil: null,
      holding: true,
    } satisfies AiBusySummary;
    const [view] = describeAiBusy(
      [busy],
      [assign("recaps", GPU)],
      [slow(HARBOUR), wait("recaps_busy")],
      now,
    );
    expect(view!.held).toEqual([{ job: "recaps", sessions: 1 }]);
  });
});
