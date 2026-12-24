import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  DATABASE_ERROR: "Database error: ",
  SESSION_PROBLEM_KINDS: ["failed", "partial", "stuck", "names"],
  isAdmin: vi.fn(),
  audioLimit: vi.fn((): { days: number | null; problem: unknown } => ({
    days: null,
    problem: null,
  })),
  audioLimitWarning: vi.fn(),
  getDifferingAudioLimits: vi.fn(async (): Promise<unknown> => null),
  getSessionDetail: vi.fn(),
  // As in @rainbot/db's domain.ts.
  aiHeldJob: (reason: string) => reason.split("_")[0],
  isAiOutageWait: (reason: string | null) => reason?.endsWith("_unreachable") ?? false,
  isAiBusyWait: (reason: string | null) => reason?.endsWith("_busy") ?? false,
  listAiAssignments: vi.fn(),
  listAiBusy: vi.fn(),
  listAiOutages: vi.fn(),
  listAiSettingsWaits: vi.fn(),
  listFailedWorldUpdates: vi.fn(),
  listHandledWorldUpdates: vi.fn(),
  listSessionProblems: vi.fn(),
  markSessionProblemHandled: vi.fn(),
  markWorldUpdateHandled: vi.fn(),
  markWorldHeadHandled: vi.fn(),
  reopenSessionProblem: vi.fn(),
  reopenWorldUpdate: vi.fn(),
  reopenWorldHead: vi.fn(),
  listStoppedWork: vi.fn(),
  listStuckWorldUpdates: vi.fn(),
  listUnusedClips: vi.fn(),
  listUndeletedClips: vi.fn(),
  markUndeletedClipsHandled: vi.fn(),
  reopenUndeletedClips: vi.fn(),
  markUnusedClipsHandled: vi.fn(),
  reopenUnusedClips: vi.fn(),
  listStorageOutages: vi.fn(),
  getRecorderProblem: vi.fn(),
  maxHoldText: () => "7 days",
  restartStuckRun: vi.fn(),
  restartStoppedWork: vi.fn(),
  restartStuckWorldUpdate: vi.fn(),
  stopLostRecording: vi.fn(),
  recordingStallMs: vi.fn(() => 30 * 60_000),
  STUCK_PROCESSING_MS: 2 * 60 * 60_000,
  STUCK_RECORDING_MS: 12 * 60 * 60_000,
}));
const storage = vi.hoisted(() => ({
  sharedBucketName: vi.fn((): string | null => null),
  audioBucketName: () => "audio",
}));
const worker = vi.hoisted(() => ({ requestWorldUpdateRetry: vi.fn() }));

vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/worker", () => worker);
vi.mock("@rainbot/storage", () => storage);
const uploads = vi.hoisted(() => ({ listStuckUploads: vi.fn() }));
vi.mock("$lib/server/keep-upload", () => uploads);

const { actions, load } = await import("./+page.server.ts");

const ADMIN = "user-admin";
const DM = "user-dm";
const RUN = "aaaaaaaa-0000-0000-0000-000000000001";

function event(userId: string | null, form: Record<string, string> = {}, search = "") {
  return {
    locals: { user: userId ? { id: userId } : null },
    url: new URL(`http://localhost/admin/failures${search}`),
    request: new Request("http://localhost/admin/failures", {
      method: "POST",
      body: new URLSearchParams(form),
    }),
  } as never;
}

async function outcome(run: () => unknown): Promise<{ status: number; location?: string }> {
  try {
    const result = (await run()) as { status?: number } | undefined;
    return { status: result?.status ?? 200 };
  } catch (thrown) {
    const { status, location } = thrown as { status: number; location?: string };
    return { status, location };
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  // Site admin is the only thing that counts; campaign roles never do.
  db.isAdmin.mockImplementation(async (userId: string) => userId === ADMIN);
  db.getSessionDetail.mockResolvedValue({ recap: "They walked.", transcriptHasLines: true });
  uploads.listStuckUploads.mockResolvedValue({ uploads: [], error: null });
  db.listSessionProblems.mockResolvedValue([]);
  db.listAiSettingsWaits.mockResolvedValue([]);
  db.listAiOutages.mockResolvedValue([]);
  db.listAiBusy.mockResolvedValue([]);
  db.listAiAssignments.mockResolvedValue([]);
  db.listFailedWorldUpdates.mockResolvedValue([]);
  db.listHandledWorldUpdates.mockResolvedValue([]);
  db.listStoppedWork.mockResolvedValue([]);
  db.listStuckWorldUpdates.mockResolvedValue([]);
  db.listUnusedClips.mockResolvedValue([]);
  db.listUndeletedClips.mockResolvedValue([]);
  db.listStorageOutages.mockResolvedValue([]);
  db.getRecorderProblem.mockResolvedValue(null);
});

describe("admin failures page", () => {
  it("sends a signed-out visitor to sign in and refuses a campaign's DM", async () => {
    expect((await outcome(() => load(event(null)))).status).toBe(303);
    expect((await outcome(() => load(event(DM)))).status).toBe(403);
    expect(db.listSessionProblems).not.toHaveBeenCalled();
    expect(db.listAiSettingsWaits).not.toHaveBeenCalled();
  });

  it("warns about one bucket for everything, counted and never handled", async () => {
    storage.sharedBucketName.mockReturnValue("libby-files");
    try {
      expect(await load(event(ADMIN))).toMatchObject({
        sharedBucket: "libby-files",
        counts: { open: 1, handled: 0, all: 1 },
      });
      expect(await load(event(ADMIN, {}, "?show=handled"))).toMatchObject({
        sharedBucket: null,
        counts: { open: 1, handled: 0, all: 1 },
      });
    } finally {
      storage.sharedBucketName.mockReturnValue(null);
    }
    expect(await load(event(ADMIN))).toMatchObject({ sharedBucket: null, counts: { open: 0 } });
  });

  it("refuses to mark or reopen a problem for anyone but a site admin", async () => {
    const form = { runId: RUN, kind: "failed" };
    expect((await outcome(() => actions.handle(event(DM, form)))).status).toBe(403);
    expect((await outcome(() => actions.reopen(event(null, form)))).status).toBe(401);
    expect(db.markSessionProblemHandled).not.toHaveBeenCalled();
    expect(db.reopenSessionProblem).not.toHaveBeenCalled();
  });

  it("marks a problem handled by the admin and reopens it", async () => {
    await actions.handle(event(ADMIN, { runId: RUN, kind: "partial" }));
    expect(db.markSessionProblemHandled).toHaveBeenCalledWith(RUN, "partial", ADMIN);
    await actions.reopen(event(ADMIN, { runId: RUN, kind: "partial" }));
    expect(db.reopenSessionProblem).toHaveBeenCalledWith(RUN, "partial");
  });

  it("rejects an unknown kind", async () => {
    const result = await outcome(() => actions.handle(event(ADMIN, { runId: RUN, kind: "x" })));
    expect(result.status).toBe(400);
  });

  it("lists open problems by default and handled ones on request", async () => {
    const base = {
      runId: RUN,
      runKind: "recording",
      sessionId: "s1",
      sessionTitle: "A",
      sessionNumber: 1,
      sessionStatus: "failed",
      sessionStartedAt: new Date(),
      campaignId: "c1",
      campaignName: "C",
      at: new Date(),
      step: "recapping",
      error: null,
      hasTranscript: true,
      hasRecap: true,
      lostClips: 0,
      unsplitTracks: 0,
      clipFailures: {
        retryableClips: 0,
        storageClips: 0,
        storageHeldFor: null,
        lostClips: 0,
        goneTracks: [],
      },
      failedClips: 0,
      lateClips: 0,
      lateClipStart: "never",
      transcribedClips: 0,
      silentClips: 0,
      goneClips: 0,
      unreadRecordings: 0,
      readAudio: 0,
      gaps: { lost: 0, unread: 0, failed: 0, seconds: 0 },
      handledBy: null,
    };
    db.listSessionProblems.mockResolvedValue([
      { ...base, kind: "failed", handledAt: null },
      { ...base, kind: "stuck", handledAt: new Date() },
    ]);
    const open = (await load(event(ADMIN))) as { problems: { kind: string }[]; counts: unknown };
    expect(open.problems.map((p) => p.kind)).toEqual(["failed"]);
    expect(open.counts).toEqual({ open: 1, handled: 1, all: 2 });
    const handled = (await load(event(ADMIN, {}, "?show=handled"))) as {
      problems: { kind: string }[];
    };
    expect(handled.problems.map((p) => p.kind)).toEqual(["stuck"]);
  });
});

describe("sessions on hold for the AI settings", () => {
  const wait = {
    stage: "run",
    sessionId: "s2",
    sessionTitle: null,
    sessionStatus: "transcribing",
    sessionStartedAt: new Date("2026-12-18T15:00:00Z"),
    sessionNumber: 2,
    campaignId: "c1",
    campaignName: "C",
    reason: "transcription_refused",
    cause: "settings",
    detail: "Provider Whisper (whisper-1) answered 401: invalid key",
    since: new Date("2026-12-18T02:00:00Z"),
  };

  it("lists each held session once, with the fix in AI providers and no Mark handled", async () => {
    db.listAiSettingsWaits.mockResolvedValue([
      { ...wait, stage: "world", reason: "recaps_no_model" },
      wait,
    ]);
    const page = (await load(event(ADMIN))) as {
      problems: { kind: string; reason: string; fixHref: string | null; retry: unknown }[];
      counts: { open: number };
    };
    expect(page.problems).toHaveLength(1);
    expect(page.problems[0]).toMatchObject({
      kind: "on-hold",
      fixHref: "/admin/ai",
      retry: null,
      reason: expect.stringMatching(/^Libby can't transcribe this session yet/),
      session: { title: null, number: 2, startedAt: new Date("2026-12-18T15:00:00Z") },
    });
    expect(page.counts.open).toBe(1);
  });

  it("gives no run-again control to anything Libby resumes by herself", async () => {
    db.listAiSettingsWaits.mockResolvedValue([
      wait,
      { ...wait, sessionId: "s3", reason: "transcription_unreachable", cause: "outage" },
    ]);
    const page = (await load(event(ADMIN))) as {
      problems: { retry: unknown; worldRetry: boolean; fix: unknown }[];
      outages: { held: Record<string, unknown>[] };
    };
    for (const view of page.problems) {
      expect(view).toMatchObject({ retry: null, worldRetry: false, fix: null });
    }
    // Outage holds are listed by name only.
    expect(page.outages.held).toHaveLength(1);
    for (const hold of page.outages.held) {
      expect(Object.keys(hold)).not.toEqual(expect.arrayContaining(["retry"]));
    }
  });

  it("leaves out a held session that is already listed as failed", async () => {
    db.listSessionProblems.mockResolvedValue([
      {
        kind: "failed",
        runId: RUN,
        runKind: "recording",
        sessionId: "s2",
        sessionTitle: null,
        sessionStatus: "failed",
        sessionStartedAt: new Date(),
        campaignId: "c1",
        campaignName: "C",
        at: new Date(),
        step: "recapping",
        error: null,
        hasTranscript: true,
        hasRecap: true,
        lostClips: 0,
        unsplitTracks: 0,
        clipFailures: {
          retryableClips: 0,
          storageClips: 0,
          storageHeldFor: null,
          lostClips: 0,
          goneTracks: [],
        },
        failedClips: 0,
        lateClips: 0,
        lateClipStart: "never",
        transcribedClips: 0,
        silentClips: 0,
        goneClips: 0,
        unreadRecordings: 0,
        readAudio: 0,
        gaps: { lost: 0, unread: 0, failed: 0, seconds: 0 },
        handledAt: null,
        handledBy: null,
      },
    ]);
    db.listAiSettingsWaits.mockResolvedValue([
      { ...wait, stage: "world", reason: "recaps_no_model" },
    ]);
    const page = (await load(event(ADMIN))) as { problems: { kind: string }[] };
    expect(page.problems.map((p) => p.kind)).toEqual(["failed"]);
  });

  function failedProblem(kind: "failed" | "stuck", sessionId: string) {
    return {
      kind,
      runId: RUN,
      runKind: "recording",
      sessionId,
      sessionTitle: null,
      sessionStatus: kind === "failed" ? "failed" : "transcribing",
      sessionStartedAt: new Date(),
      campaignId: "c1",
      campaignName: "C",
      at: new Date(),
      step: "transcribing",
      error: null,
      hasTranscript: false,
      hasRecap: false,
      lostClips: 0,
      unsplitTracks: 0,
      clipFailures: {
        retryableClips: 0,
        storageClips: 0,
        storageHeldFor: null,
        lostClips: 0,
        goneTracks: [],
      },
      failedClips: 0,
      lateClips: 0,
      lateClipStart: "never",
      transcribedClips: 0,
      silentClips: 0,
      goneClips: 0,
      unreadRecordings: 0,
      readAudio: 0,
      gaps: { lost: 0, unread: 0, failed: 0, seconds: 0 },
      handledAt: null,
      handledBy: null,
    };
  }

  const outage = {
    providerId: "p1",
    job: "transcription",
    providerName: "Home GPU",
    baseUrl: "http://10.0.0.2:8080/v1",
    error: "connect ECONNREFUSED 10.0.0.2:8080",
    startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
    probes: 6,
    nextProbeAt: new Date(Date.now() + 5 * 60 * 1000),
    probeStartedAt: null,
    answeredAt: null,
  };
  const outageWait = {
    ...wait,
    sessionId: "s3",
    reason: "transcription_unreachable",
    cause: "outage",
    detail: "connect ECONNREFUSED 10.0.0.2:8080",
  };

  it("shows an outage on its own, beside a settings hold, with no fix in AI providers", async () => {
    db.listAiOutages.mockResolvedValue([outage]);
    db.listAiSettingsWaits.mockResolvedValue([wait, outageWait]);
    db.listAiAssignments.mockResolvedValue([
      { campaignId: null, job: "transcription", providerId: "p1", model: "whisper" },
    ]);
    const page = (await load(event(ADMIN))) as {
      problems: { kind: string; sessionId: string; fixHref: string | null }[];
      outages: {
        outages: { providerName: string; startedAt: Date; reason: string; nextCheck: unknown }[];
        held: { session: { title: string | null }; step: string }[];
      };
      counts: { open: number; all: number };
    };
    // The settings hold keeps its fix button; the outage-held session is not
    // among the problems.
    expect(page.problems).toEqual([
      expect.objectContaining({ kind: "on-hold", sessionId: "s2", fixHref: "/admin/ai" }),
    ]);
    expect(page.outages.outages).toEqual([
      expect.objectContaining({ providerName: "Home GPU", startedAt: outage.startedAt }),
    ]);
    expect(page.outages.outages[0]!.reason).toMatch(/picks it back up/);
    // Read the way the admin AI page reads it (describeAiOutages).
    expect(page.outages.outages[0]).toMatchObject({
      nextCheck: { kind: "at", at: outage.nextProbeAt },
      held: [{ job: "transcription", sessions: 1 }],
    });
    expect(page.outages.outages[0]).not.toHaveProperty("fixHref");
    expect(page.outages.held).toEqual([expect.objectContaining({ step: "Transcribing" })]);
    // One for the settings hold, one for the outage: the session held behind
    // the outage adds nothing.
    expect(page.counts).toMatchObject({ open: 2, all: 2 });
  });

  describe("for the storage", () => {
    const startedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const away = [
      { bucket: "audio", operation: "read", error: "connect ECONNREFUSED", startedAt },
      { bucket: "artifacts", operation: "write", error: "SlowDown", startedAt: new Date() },
    ];
    const storageWait = {
      ...wait,
      sessionId: "s3",
      reason: "storage_unreachable",
      cause: "storage",
      step: "summarizing",
      detail: "artifacts/s3/ledger.json: no answer",
    };
    type Page = {
      problems: { kind: string; sessionId: string }[];
      storage: {
        since: Date;
        errors: string[];
        held: { step: string; key: string }[];
        maxHold: string;
      } | null;
      counts: { open: number; all: number };
    };

    it("shows one outage with the sessions it holds, counted once", async () => {
      db.listStorageOutages.mockResolvedValue(away);
      db.listAiSettingsWaits.mockResolvedValue([
        wait,
        storageWait,
        { ...storageWait, sessionId: "s4", stage: "world", step: undefined },
        { ...storageWait, sessionId: "s5" },
      ]);
      db.listSessionProblems.mockResolvedValue([failedProblem("stuck", "s5")]);
      const page = (await load(event(ADMIN))) as Page;
      expect(page.storage).toMatchObject({
        since: startedAt,
        errors: ["read audio: connect ECONNREFUSED", "write artifacts: SlowDown"],
        maxHold: "7 days",
      });
      expect(page.storage!.held.map((hold) => hold.step).toSorted()).toEqual([
        "Updating the world",
        "Writing the session notes",
      ]);
      expect(page.problems.map((problem) => problem.sessionId).toSorted()).toEqual(["s2", "s5"]);
      expect(page.counts).toMatchObject({ open: 3, all: 3 });

      const handled = (await load(event(ADMIN, {}, "?show=handled"))) as Page;
      expect(handled.storage).toBeNull();
    });

    it("shows nothing once it is back, while the sessions haven't tried again", async () => {
      db.listAiSettingsWaits.mockResolvedValue([storageWait]);
      const page = (await load(event(ADMIN))) as Page;
      expect(page).toMatchObject({ storage: null, problems: [], counts: { open: 0 } });
    });

    it("lists a session held for one object on its own, with nothing to press", async () => {
      db.listAiSettingsWaits.mockResolvedValue([{ ...storageWait, cause: "storage-object" }]);
      const page = (await load(event(ADMIN))) as Page;
      expect(page.storage).toBeNull();
      expect(page.problems).toEqual([
        expect.objectContaining({
          kind: "storage-hold",
          sessionId: "s3",
          step: "Writing the session notes",
          reason:
            "The object storage keeps failing on one of this session's files, though it answers otherwise. The raw error names the file; check the storage's own logs for it. Libby will keep trying for 7 days. After that the session fails and can be run again. Only if a single clip is the one file still failing does she leave it out and finish without it.",
          error: "artifacts/s3/ledger.json: no answer",
          fixHref: null,
          fix: null,
          retry: null,
        }),
      ]);
      expect(page.counts.open).toBe(1);
    });
  });

  it("gives a provider down for two jobs one entry per job, each counted once", async () => {
    db.listAiOutages.mockResolvedValue([outage, { ...outage, job: "recaps" }]);
    db.listAiSettingsWaits.mockResolvedValue([
      outageWait,
      { ...outageWait, sessionId: "s4", reason: "recaps_unreachable" },
      { ...outageWait, sessionId: "s5", reason: "recaps_unreachable" },
    ]);
    db.listAiAssignments.mockResolvedValue([
      { campaignId: null, job: "transcription", providerId: "p1", model: "whisper" },
      { campaignId: null, job: "recaps", providerId: "p1", model: "qwen" },
    ]);
    const page = (await load(event(ADMIN))) as {
      outages: { outages: { key: string; job: string; held: unknown[] }[]; held: unknown[] };
      counts: { open: number };
    };
    expect(page.outages.outages.map((o) => [o.key, o.held])).toEqual([
      ["outage:p1:transcription", [{ job: "transcription", sessions: 1 }]],
      ["outage:p1:recaps", [{ job: "recaps", sessions: 2 }]],
    ]);
    expect(page.outages.held).toHaveLength(3);
    // One per provider and job; the held sessions add nothing.
    expect(page.counts.open).toBe(2);
  });

  it("never lists a failed or stuck session under an outage", async () => {
    db.listAiOutages.mockResolvedValue([outage]);
    db.listSessionProblems.mockResolvedValue([
      failedProblem("failed", "s3"),
      failedProblem("stuck", "s4"),
    ]);
    db.listAiSettingsWaits.mockResolvedValue([
      { ...outageWait, stage: "world", reason: "recaps_unreachable" },
      { ...outageWait, sessionId: "s4" },
      { ...wait, sessionId: "s4" },
    ]);
    const page = (await load(event(ADMIN))) as {
      problems: { kind: string; sessionId: string }[];
      outages: { held: unknown[] };
      counts: { open: number };
    };
    expect(page.problems.map((p) => [p.kind, p.sessionId]).toSorted()).toEqual([
      ["failed", "s3"],
      ["stuck", "s4"],
    ]);
    expect(page.outages.held).toEqual([]);
    expect(page.counts.open).toBe(3);
  });

  const busyProvider = {
    providerId: "p2",
    job: "recaps",
    providerName: "Local llama",
    baseUrl: "http://10.0.0.3:8080/v1",
    error: "Local llama / qwen is busy (429): Too Many Requests",
    strikes: 2,
    holds: 3,
    lastRejectedAt: new Date(Date.now() - 60 * 1000),
    heldSince: new Date(Date.now() - 20 * 60 * 1000),
    busyUntil: new Date(Date.now() + 60 * 1000),
    releaseAt: null,
    queuedUntil: null,
    holding: true,
  };
  const busyWait = {
    ...wait,
    sessionId: "s5",
    stage: "run",
    reason: "recaps_busy",
    cause: "busy",
    detail: busyProvider.error,
  };
  type BusyPage = {
    problems: { kind: string; sessionId: string; retry: unknown }[];
    outages: {
      outages: unknown[];
      held: { key: string }[];
      busy: {
        providerName: string;
        since: Date;
        reason: string;
        nextRequestAt: Date | null;
        held: { job: string; sessions: number }[];
      }[];
      busyHeld: { key: string; step: string }[];
    };
    counts: { open: number; all: number };
  };

  it("shows a busy provider on its own, with the sessions it holds and no action", async () => {
    db.listAiBusy.mockResolvedValue([
      busyProvider,
      // A single strike holds nothing and isn't listed.
      { ...busyProvider, providerId: "p3", heldSince: null, busyUntil: null, holding: false },
    ]);
    db.listAiOutages.mockResolvedValue([outage]);
    db.listAiSettingsWaits.mockResolvedValue([wait, outageWait, busyWait]);
    db.listAiAssignments.mockResolvedValue([
      { campaignId: null, job: "transcription", providerId: "p1", model: "whisper" },
      { campaignId: null, job: "recaps", providerId: "p2", model: "qwen" },
    ]);
    const page = (await load(event(ADMIN))) as BusyPage;
    // Only the settings hold is a problem; the busy-held session is listed
    // under the busy provider, with nothing to click.
    expect(page.problems).toEqual([expect.objectContaining({ kind: "on-hold", sessionId: "s2" })]);
    expect(page.outages.busy).toEqual([
      expect.objectContaining({
        providerName: "Local llama",
        since: busyProvider.heldSince,
        nextRequestAt: busyProvider.busyUntil,
        held: [{ job: "recaps", sessions: 1 }],
      }),
    ]);
    expect(page.outages.busy[0]!.reason).toMatch(
      /^This provider has been too busy to take more of Libby's requests for 20 minutes\. .*as soon as the provider has room\.$/,
    );
    expect(page.outages.busy[0]).not.toHaveProperty("retry");
    expect(page.outages.busy[0]).not.toHaveProperty("fixHref");
    expect(page.outages.busyHeld).toEqual([
      expect.objectContaining({ key: "busy-hold:run:s5", step: "Writing the recap" }),
    ]);
    expect(page.outages.held.map((hold) => hold.key)).toEqual(["outage-hold:run:s3"]);
    // The settings hold, the outage and the busy provider, once each.
    expect(page.counts).toMatchObject({ open: 3, all: 3 });
  });

  it("never lists a failed or stuck session under a busy provider", async () => {
    db.listAiBusy.mockResolvedValue([busyProvider]);
    db.listSessionProblems.mockResolvedValue([failedProblem("stuck", "s5")]);
    db.listAiSettingsWaits.mockResolvedValue([busyWait]);
    const page = (await load(event(ADMIN))) as BusyPage;
    expect(page.problems.map((p) => [p.kind, p.sessionId])).toEqual([["stuck", "s5"]]);
    expect(page.outages.busyHeld).toEqual([]);
    // The stuck run and the busy provider.
    expect(page.counts.open).toBe(2);
  });

  const slowWait = {
    ...wait,
    sessionId: "s6",
    stage: "run",
    reason: "recaps_busy",
    cause: "slow",
    detail: "Local llama / qwen was slow to answer: no answer within 30 minutes",
    since: new Date(Date.now() - 40 * 60 * 1000),
    resendAt: new Date(Date.now() + 60 * 1000),
  };
  type SlowPage = {
    problems: { kind: string; sessionId: string }[];
    outages: {
      busy: { held: { job: string; sessions: number }[] }[];
      busyHeld: { key: string }[];
      slow: Record<string, unknown>[];
      slowHeld: { key: string; step: string }[];
    };
    counts: { open: number; all: number };
  };

  it("shows a slow provider apart from a busy one, with the sessions it holds and no action", async () => {
    db.listAiBusy.mockResolvedValue([busyProvider]);
    db.listAiSettingsWaits.mockResolvedValue([
      busyWait,
      slowWait,
      { ...slowWait, sessionId: "s7" },
    ]);
    db.listAiAssignments.mockResolvedValue([
      {
        campaignId: null,
        job: "recaps",
        providerId: "p2",
        providerName: "Local llama",
        model: "qwen",
      },
    ]);
    const page = (await load(event(ADMIN))) as SlowPage;
    // Neither hold is a problem of its own: nothing failed or stuck.
    expect(page.problems).toEqual([]);
    // The busy provider holds only the 429-held session.
    expect(page.outages.busy[0]!.held).toEqual([{ job: "recaps", sessions: 1 }]);
    expect(page.outages.busyHeld.map((hold) => hold.key)).toEqual(["busy-hold:run:s5"]);
    expect(page.outages.slow).toEqual([
      expect.objectContaining({
        providerName: "Local llama",
        job: "recaps",
        since: slowWait.since,
        resendAt: slowWait.resendAt,
        sessions: 2,
        error: slowWait.detail,
      }),
    ]);
    expect(page.outages.slow[0]!.reason).toMatch(
      /^This provider is answering too slowly for Libby's requests to finish within their timeout\. Libby sends the held work again a minute after each timeout without spending an attempt/,
    );
    expect(page.outages.slow[0]).not.toHaveProperty("retry");
    expect(page.outages.slow[0]).not.toHaveProperty("worldRetry");
    expect(page.outages.slow[0]).not.toHaveProperty("fixHref");
    expect(page.outages.slowHeld.map((hold) => [hold.key, hold.step])).toEqual([
      ["slow-hold:run:s6", "Writing the recap"],
      ["slow-hold:run:s7", "Writing the recap"],
    ]);
    // The busy provider and the slow one, once each, as the badge counts them.
    expect(page.counts).toMatchObject({ open: 2, all: 2 });
  });

  it("never lists a failed or stuck session under a slow provider", async () => {
    db.listSessionProblems.mockResolvedValue([failedProblem("stuck", "s6")]);
    db.listAiSettingsWaits.mockResolvedValue([slowWait]);
    db.listAiAssignments.mockResolvedValue([
      {
        campaignId: null,
        job: "recaps",
        providerId: "p2",
        providerName: "Local llama",
        model: "qwen",
      },
    ]);
    const page = (await load(event(ADMIN))) as SlowPage;
    expect(page.problems.map((p) => [p.kind, p.sessionId])).toEqual([["stuck", "s6"]]);
    expect(page.outages.slow).toEqual([]);
    expect(page.outages.slowHeld).toEqual([]);
    expect(page.counts.open).toBe(1);
  });

  it("shows no outage on the handled view", async () => {
    db.listAiOutages.mockResolvedValue([outage]);
    db.listAiBusy.mockResolvedValue([busyProvider]);
    const page = (await load(event(ADMIN, {}, "?show=handled"))) as {
      outages: { outages: unknown[]; busy: unknown[] };
      counts: { open: number; handled: number };
    };
    expect(page.outages.outages).toEqual([]);
    expect(page.outages.busy).toEqual([]);
    expect(page.counts).toMatchObject({ open: 2, handled: 0 });
  });
});

describe("failed world updates", () => {
  const WORLD_PASSED =
    "A later session has been added to the world since, and Libby adds sessions in order, so she can't add this one any more. Its recap and transcript are safe.";
  const update = {
    sessionId: "manual-1797647341029-4d155592",
    sessionTitle: null,
    sessionStartedAt: new Date("2026-12-10T15:00:00Z"),
    campaignId: "c1",
    campaignName: "The Salt Crown",
    error: "AI_NoObjectGeneratedError: No object generated: response did not match schema.",
    attempts: 13,
    failedAt: new Date("2026-12-11T02:00:00Z"),
    retry: "available",
    kept: { hasRecap: true, hasTranscript: true },
  };
  type View = {
    key: string;
    kind: string;
    session: { title: string | null };
    reason: string;
    step: string;
    worldRetry: boolean;
    fixHref: string | null;
    fix: { text: string; href: string | null } | null;
    handledBy: string | null;
  };
  type Data = { problems: View[]; counts: Record<string, number> };

  it("lists one as its own kind, named like everywhere else, with a retry only when it can work", async () => {
    db.listFailedWorldUpdates.mockResolvedValue([
      update,
      {
        ...update,
        sessionId: "s-later",
        sessionTitle: "The Drowned Bell",
        retry: "later-sessions",
      },
      { ...update, sessionId: "s-unfinished", sessionTitle: "Ashes", retry: "session-unfinished" },
    ]);
    const data = (await load(event(ADMIN))) as Data;
    const byKey = new Map(data.problems.map((view) => [view.key, view]));
    const available = byKey.get(`world:${update.sessionId}`)!;
    expect(available).toMatchObject({
      kind: "world",
      session: { title: null, startedAt: update.sessionStartedAt },
      step: "Updating the world",
      worldRetry: true,
      fixHref: null,
    });
    expect(available.reason).toMatch(
      /^Libby gave up adding this session to the world after 13 attempts\. Libby couldn't use the AI model's answer\./,
    );
    expect(available.fix).toMatchObject({ href: "/admin/ai" });

    const later = byKey.get("world:s-later")!;
    expect(later.worldRetry).toBe(false);
    expect(later.fix).toBeNull();
    expect(later.reason).toBe(
      `Libby gave up adding this session to the world after 13 attempts. ${WORLD_PASSED} Mark this handled once you've seen it.`,
    );

    const unfinished = byKey.get("world:s-unfinished")!;
    expect(unfinished.worldRetry).toBe(false);
    expect(unfinished.reason).toMatch(/Libby is regenerating it, or it failed\./);

    expect(data.counts).toEqual({ open: 3, handled: 0, all: 3 });
  });

  it("lists it beside a failure of the same session's run", async () => {
    db.listFailedWorldUpdates.mockResolvedValue([{ ...update, sessionId: "s1" }]);
    db.listSessionProblems.mockResolvedValue([
      {
        kind: "stuck",
        runId: RUN,
        runKind: "inference",
        sessionId: "s1",
        sessionTitle: "A",
        sessionStatus: "summarizing",
        sessionStartedAt: new Date(),
        campaignId: "c1",
        campaignName: "C",
        at: new Date(),
        step: "recapping",
        error: null,
        hasTranscript: true,
        hasRecap: true,
        lostClips: 0,
        unsplitTracks: 0,
        clipFailures: {
          retryableClips: 0,
          storageClips: 0,
          storageHeldFor: null,
          lostClips: 0,
          goneTracks: [],
        },
        failedClips: 0,
        lateClips: 0,
        lateClipStart: "never",
        transcribedClips: 0,
        silentClips: 0,
        goneClips: 0,
        unreadRecordings: 0,
        readAudio: 0,
        gaps: { lost: 0, unread: 0, failed: 0, seconds: 0 },
        handledAt: null,
        handledBy: null,
      },
    ]);
    const data = (await load(event(ADMIN))) as Data;
    expect(data.problems.map((view) => view.key).toSorted()).toEqual([`stuck:${RUN}`, "world:s1"]);
    expect(data.counts.open).toBe(2);
  });

  it("moves one an admin marked handled to the handled view", async () => {
    db.listFailedWorldUpdates.mockResolvedValue([update]);
    db.listHandledWorldUpdates.mockResolvedValue([
      { sessionId: update.sessionId, handledAt: new Date(), handledBy: "Mira" },
    ]);
    const open = (await load(event(ADMIN))) as Data;
    expect(open.problems).toEqual([]);
    expect(open.counts).toEqual({ open: 0, handled: 1, all: 1 });
    const handled = (await load(event(ADMIN, {}, "?show=handled"))) as Data;
    expect(handled.problems.map((view) => [view.key, view.handledBy])).toEqual([
      [`world:${update.sessionId}`, "Mira"],
    ]);
  });

  it("doesn't ask to mark one handled that already is", async () => {
    db.listFailedWorldUpdates.mockResolvedValue([{ ...update, retry: "later-sessions" }]);
    db.listHandledWorldUpdates.mockResolvedValue([
      { sessionId: update.sessionId, handledAt: new Date(), handledBy: "Mira" },
    ]);
    const handled = (await load(event(ADMIN, {}, "?show=handled"))) as Data;
    expect(handled.problems[0].reason).toMatch(/Its recap and transcript are safe\.$/);
  });

  it("calls nothing safe that a session passed by a later one doesn't have", async () => {
    const kept = { hasRecap: false, hasTranscript: false };
    db.listFailedWorldUpdates.mockResolvedValue([{ ...update, retry: "later-sessions", kept }]);
    const data = (await load(event(ADMIN))) as Data;
    expect(data.problems[0].reason).toMatch(
      /can't add this one any more\. Mark this handled once you've seen it\.$/,
    );

    db.getSessionDetail.mockResolvedValue({ recap: null, transcriptHasLines: false });
    worker.requestWorldUpdateRetry.mockResolvedValueOnce({ kind: "later-sessions" });
    expect(
      await actions.retryWorldUpdate(event(ADMIN, { sessionId: update.sessionId })),
    ).toMatchObject({
      data: { message: expect.stringMatching(/can't add this one any more\.$/) },
    });
  });

  it("marks one handled and reopens it by session", async () => {
    const form = { kind: "world", sessionId: update.sessionId };
    expect(await actions.handle(event(ADMIN, form))).toEqual({
      handled: `world:${update.sessionId}`,
    });
    expect(db.markWorldUpdateHandled).toHaveBeenCalledWith(update.sessionId, ADMIN);
    await actions.reopen(event(ADMIN, form));
    expect(db.reopenWorldUpdate).toHaveBeenCalledWith(update.sessionId);
    expect(db.markSessionProblemHandled).not.toHaveBeenCalled();
    const bad = await outcome(() =>
      actions.handle(event(ADMIN, { kind: "world", sessionId: "../x" })),
    );
    expect(bad.status).toBe(400);
  });

  it("lets only a site admin retry one, or mark it handled", async () => {
    const form = { kind: "world", sessionId: update.sessionId };
    expect((await outcome(() => actions.retryWorldUpdate(event(DM, form)))).status).toBe(403);
    expect((await outcome(() => actions.retryWorldUpdate(event(null, form)))).status).toBe(401);
    expect((await outcome(() => actions.handle(event(DM, form)))).status).toBe(403);
    expect((await outcome(() => actions.reopen(event(DM, form)))).status).toBe(403);
    expect(worker.requestWorldUpdateRetry).not.toHaveBeenCalled();
    expect(db.markWorldUpdateHandled).not.toHaveBeenCalled();
    expect(db.reopenWorldUpdate).not.toHaveBeenCalled();
  });

  it("says what happened for every result of a retry", async () => {
    const form = { sessionId: update.sessionId };
    worker.requestWorldUpdateRetry.mockResolvedValueOnce({ kind: "queued", campaignId: "c1" });
    expect(await actions.retryWorldUpdate(event(ADMIN, form))).toMatchObject({
      worldRetried: update.sessionId,
      message: expect.stringMatching(/^Libby put the world update back in line\./),
    });
    expect(worker.requestWorldUpdateRetry).toHaveBeenCalledWith(update.sessionId);

    const refusals = {
      "later-sessions": WORLD_PASSED,
      "session-unfinished":
        /puts the world update back in line by itself, unless a later session has been added to the world by then\./,
      "notes-withheld":
        /^Libby won't add this session to the world until its recap is rewritten\.$/,
      "not-failed": /isn't failed any more/,
    };
    for (const [kind, message] of Object.entries(refusals)) {
      worker.requestWorldUpdateRetry.mockResolvedValueOnce({ kind });
      const result = (await actions.retryWorldUpdate(event(ADMIN, form))) as {
        status: number;
        data: { message: string };
      };
      expect(result.status).toBe(409);
      expect(result.data.message).toMatch(message);
    }

    // Without a recap there is none to rewrite.
    db.getSessionDetail.mockResolvedValue({ recap: null, transcriptHasLines: true });
    worker.requestWorldUpdateRetry.mockResolvedValueOnce({ kind: "notes-withheld" });
    expect(await actions.retryWorldUpdate(event(ADMIN, form))).toMatchObject({
      data: { message: "Libby won't add this session to the world until its recap is written." },
    });

    const bad = (await actions.retryWorldUpdate(event(ADMIN, { sessionId: "" }))) as {
      status: number;
    };
    expect(bad.status).toBe(400);
  });
});

describe("stuck session retries", () => {
  const form = { runId: RUN, lastProgress: "1797600000000" };

  it("are refused to everyone but a site admin, before touching the session", async () => {
    expect((await outcome(() => actions.restartStuck(event(DM, form)))).status).toBe(403);
    expect((await outcome(() => actions.restartStuck(event(null, form)))).status).toBe(401);
    expect((await outcome(() => actions.stopRecording(event(DM, form)))).status).toBe(403);
    expect((await outcome(() => actions.stopRecording(event(null, form)))).status).toBe(401);
    expect(db.restartStuckRun).not.toHaveBeenCalled();
    expect(db.stopLostRecording).not.toHaveBeenCalled();
  });

  it("restarts the step with the progress the page showed", async () => {
    db.restartStuckRun.mockResolvedValue({ kind: "restarted", step: "recapping" });
    const result = await actions.restartStuck(event(ADMIN, form));
    expect(db.restartStuckRun).toHaveBeenCalledWith(RUN, 1797600000000);
    expect(result).toMatchObject({ restarted: `stuck:${RUN}` });
  });

  it("restarts a room recording's speaker detection the same way", async () => {
    db.restartStuckRun.mockResolvedValue({ kind: "restarted", step: "detecting" });
    const result = await actions.restartStuck(event(ADMIN, form));
    expect(db.restartStuckRun).toHaveBeenCalledWith(RUN, 1797600000000);
    expect(result).toMatchObject({
      restarted: `stuck:${RUN}`,
      message: "Libby picked that session up again.",
    });
  });

  it("refuses a run that moved or still has a live job", async () => {
    db.restartStuckRun.mockResolvedValue({ kind: "moved" });
    expect((await outcome(() => actions.restartStuck(event(ADMIN, form)))).status).toBe(409);
    db.restartStuckRun.mockResolvedValue({ kind: "live-job" });
    const live = (await actions.restartStuck(event(ADMIN, form))) as {
      status: number;
      data: { message: string };
    };
    expect(live.status).toBe(409);
    expect(live.data.message).toMatch(/^Libby still has a job queued or running/);
    expect(live.data.message).not.toMatch(/admin|Libby team|notified/i);
  });

  it("rejects a missing or malformed progress time", async () => {
    for (const lastProgress of ["", "soon", "-5"]) {
      const result = await outcome(() =>
        actions.restartStuck(event(ADMIN, { runId: RUN, lastProgress })),
      );
      expect(result.status).toBe(400);
    }
    expect(db.restartStuckRun).not.toHaveBeenCalled();
  });

  it("stops a lost recording, or leaves one that may still be recording", async () => {
    db.stopLostRecording.mockResolvedValue({ kind: "stopped" });
    expect(await actions.stopRecording(event(ADMIN, form))).toMatchObject({
      restarted: `stuck:${RUN}`,
    });
    expect(db.stopLostRecording).toHaveBeenCalledWith(RUN);
    db.stopLostRecording.mockResolvedValue({ kind: "still-recording" });
    expect((await outcome(() => actions.stopRecording(event(ADMIN, form)))).status).toBe(409);
  });
});

describe("stuck world updates", () => {
  const stuck = {
    sessionId: "manual-1797647341029-4d155592",
    sessionTitle: "The Drowned Bell",
    sessionNumber: 4,
    sessionStartedAt: new Date("2026-12-10T15:00:00Z"),
    campaignId: "c1",
    campaignName: "The Salt Crown",
    stage: "pending" as const,
    at: new Date("2026-12-11T02:00:00Z"),
    waitingFor: "recaps_busy",
    error: "Home GPU/qwen is busy (429)",
    attempts: 2,
    handledAt: null,
    handledBy: null,
  };
  const form = { sessionId: stuck.sessionId, lastProgress: String(stuck.at.getTime()) };
  type View = {
    key: string;
    kind: string;
    reason: string;
    step: string;
    retry: { formAction: string; fields: Record<string, string>; label: string } | null;
    worldRetry: boolean;
  };
  type Data = {
    problems: View[];
    counts: Record<string, number>;
    outages: { busyHeld: unknown[] };
  };

  it("lists one with a restart, and not its world hold as well", async () => {
    db.listStuckWorldUpdates.mockResolvedValue([stuck]);
    db.listAiSettingsWaits.mockResolvedValue([
      {
        stage: "world",
        sessionId: stuck.sessionId,
        sessionTitle: stuck.sessionTitle,
        sessionNumber: 4,
        sessionStartedAt: stuck.sessionStartedAt,
        sessionStatus: "done",
        campaignId: "c1",
        campaignName: "The Salt Crown",
        reason: "recaps_busy",
        cause: "busy",
        since: new Date("2026-12-09T00:00:00Z"),
        detail: stuck.error,
      },
    ]);
    const data = (await load(event(ADMIN))) as Data;
    expect(data.problems).toHaveLength(1);
    const [view] = data.problems;
    expect(view).toMatchObject({
      key: `world-stuck:${stuck.sessionId}`,
      kind: "world-stuck",
      step: "Updating the world",
      worldRetry: false,
      retry: { formAction: "?/restartStuckWorld", fields: form, label: "Restart this step" },
    });
    expect(view!.reason).toMatch(/^Libby hasn't made progress adding this session to the world/);
    expect(view!.reason).toContain(
      "Libby lists a world update here after 2 hours without progress.",
    );
    expect(view!.reason).not.toMatch(/admin|Libby team|notified/i);
    expect(data.outages.busyHeld).toEqual([]);
    expect(data.counts.open).toBe(1);
  });

  // The chain stopped at a session with no world update: its job was lost
  // before the first attempt, or the session needs its recap rewritten.
  it("lists a chain stopped where it never started, or at a recap to rewrite", async () => {
    const now = Date.now();
    const unstarted = {
      ...stuck,
      stage: "not-started" as const,
      at: new Date(now - 3 * 60 * 60 * 1000),
      waitingFor: null,
      error: null,
      attempts: 0,
    };
    const needsRecap = {
      ...unstarted,
      sessionId: "old-session",
      stage: "needs-recap" as const,
      at: new Date(now - 4 * 60 * 60 * 1000),
    };
    db.listStuckWorldUpdates.mockResolvedValue([unstarted, needsRecap]);
    const data = (await load(event(ADMIN))) as Data;
    const [first, second] = data.problems;
    expect(first).toMatchObject({
      key: `world-stuck:${stuck.sessionId}`,
      kind: "world-stuck",
      retry: { formAction: "?/restartStuckWorld", label: "Restart this step" },
    });
    expect(first!.reason).toMatch(/^Libby should have started adding this session to the world/);
    expect(first!.reason).toMatch(/Later sessions of The Salt Crown wait behind it\.$/);
    expect(second).toMatchObject({
      key: "world-stuck:old-session",
      retry: { label: "Rewrite old recaps" },
    });
    expect(second!.reason).toMatch(/Libby has to rewrite its recap before adding it to the world/);
    for (const view of data.problems) {
      expect(view.reason).not.toMatch(/admin|Libby team|notified/i);
    }
    expect(data.counts.open).toBe(2);
  });

  // A dormant old campaign's stop at a session from before session notes can
  // be marked handled instead of rewriting its recaps; other stops can't.
  it("lets an admin mark a stop at a session from before session notes handled", async () => {
    const needsRecap = {
      ...stuck,
      stage: "needs-recap" as const,
      waitingFor: null,
      error: null,
      attempts: 0,
    };
    db.listStuckWorldUpdates.mockResolvedValue([
      needsRecap,
      { ...needsRecap, sessionId: "handled-1", handledAt: new Date(), handledBy: "Mira" },
      { ...needsRecap, sessionId: "unstarted-1", stage: "not-started" },
    ]);
    type Marked = { problems: (View & { markable?: boolean })[]; counts: Data["counts"] };
    const data = (await load(event(ADMIN))) as Marked;
    expect(data.problems.map((view) => [view.key, view.markable])).toEqual([
      [`world-stuck:${stuck.sessionId}`, true],
      ["world-stuck:unstarted-1", false],
    ]);
    expect(data.counts).toMatchObject({ open: 2, handled: 1 });
    const handled = (await load(event(ADMIN, {}, "?show=handled"))) as Marked;
    expect(handled.problems.map((view) => view.key)).toEqual(["world-stuck:handled-1"]);

    const key = { kind: "world-stuck", sessionId: stuck.sessionId };
    expect((await outcome(() => actions.handle(event(DM, key)))).status).toBe(403);
    expect(db.markWorldHeadHandled).not.toHaveBeenCalled();
    expect(await actions.handle(event(ADMIN, key))).toEqual({
      handled: `world-stuck:${stuck.sessionId}`,
    });
    expect(db.markWorldHeadHandled).toHaveBeenCalledWith(stuck.sessionId, ADMIN);
    await actions.reopen(event(ADMIN, key));
    expect(db.reopenWorldHead).toHaveBeenCalledWith(stuck.sessionId);
  });

  it("says when it started rewriting old recaps", async () => {
    db.restartStuckWorldUpdate.mockResolvedValue({ kind: "backfill-started", campaignId: "c1" });
    expect(await actions.restartStuckWorld(event(ADMIN, form))).toMatchObject({
      restarted: `world-stuck:${stuck.sessionId}`,
      message: expect.stringMatching(/^Libby is rewriting the recaps of that campaign's sessions/),
    });
  });

  it("restarts one with the progress the page showed, refused to all but a site admin", async () => {
    expect((await outcome(() => actions.restartStuckWorld(event(DM, form)))).status).toBe(403);
    expect(db.restartStuckWorldUpdate).not.toHaveBeenCalled();
    db.restartStuckWorldUpdate.mockResolvedValue({ kind: "restarted", campaignId: "c1" });
    expect(await actions.restartStuckWorld(event(ADMIN, form))).toMatchObject({
      restarted: `world-stuck:${stuck.sessionId}`,
    });
    expect(db.restartStuckWorldUpdate).toHaveBeenCalledWith(stuck.sessionId, stuck.at.getTime());
  });

  it("says why it was refused", async () => {
    for (const [kind, message] of [
      ["moved", /moved on since this page loaded/],
      ["waiting", /waiting on another session first/],
      ["live-job", /^Libby still has a world job queued or running/],
      [
        "later-sessions",
        /^A later session has been added to the world since, .* Its recap and transcript are safe\.$/,
      ],
      ["session-unfinished", /isn't finished/],
    ] as const) {
      db.restartStuckWorldUpdate.mockResolvedValue({ kind });
      const result = (await actions.restartStuckWorld(event(ADMIN, form))) as {
        status: number;
        data: { message: string };
      };
      expect(result.status).toBe(409);
      expect(result.data.message).toMatch(message);
    }
    const bad = await outcome(() =>
      actions.restartStuckWorld(event(ADMIN, { sessionId: stuck.sessionId, lastProgress: "x" })),
    );
    expect(bad.status).toBe(400);
  });
});

describe("clips Libby couldn't use", () => {
  const unused = {
    sessionId: "s1",
    sessionTitle: "The Long Road",
    sessionNumber: 1,
    sessionStartedAt: new Date("2026-01-01T00:00:00Z"),
    sessionDir: "/recordings/guild/s1",
    campaignId: "c1",
    campaignName: "C",
    clips: 3,
    noTranscript: false,
    foundAt: new Date("2026-01-01T05:00:00Z"),
    handledAt: null as Date | null,
    handledBy: null as string | null,
  };
  type Listed = { problems: Record<string, unknown>[]; counts: unknown };
  const view = async (over: Partial<typeof unused> = {}) => {
    db.listUnusedClips.mockResolvedValue([{ ...unused, ...over }]);
    return ((await load(event(ADMIN))) as Listed).problems[0]!;
  };

  it("lists the session with the folder, and nothing to run", async () => {
    expect(await view()).toMatchObject({
      key: "unused:s1",
      kind: "unused",
      at: unused.foundAt,
      step: null,
      error: null,
      retry: null,
      worldRetry: false,
      fixHref: null,
      folder: "/recordings/guild/s1/unusable",
      reason:
        "Libby couldn't use 3 clips from this session. She couldn't be sure they belong here, or couldn't add them. What was said in them isn't in the transcript.",
      fix: {
        text: "Libby can't add them to the session any more, and running it again won't include them. The files are on the computer her Discord bot runs on, in the folder below. If the bot runs in Docker, the folder is inside its container. They may hold the voice of someone who wasn't part of the session, so listen only if you need to, and delete them when you're done. This entry goes away once the folder is empty.",
      },
    });
  });

  it("words one clip, and a session without a transcript", async () => {
    expect(await view({ clips: 1 })).toMatchObject({
      reason:
        "Libby couldn't use 1 clip from this session. She couldn't be sure it belongs here, or couldn't add it. What was said in it isn't in the transcript.",
      fix: {
        text: "Libby can't add it to the session any more, and running it again won't include it. The file is on the computer her Discord bot runs on, in the folder below. If the bot runs in Docker, the folder is inside its container. It may hold the voice of someone who wasn't part of the session, so listen only if you need to, and delete it when you're done. This entry goes away once the folder is empty.",
      },
    });
    expect((await view({ noTranscript: true })).reason).toBe(
      "Libby couldn't use 3 clips from this session. She couldn't be sure they belong here, or couldn't add them. There is no transcript and no recap.",
    );
    expect((await view({ noTranscript: true, clips: 1 })).reason).toBe(
      "Libby couldn't use 1 clip from this session. She couldn't be sure it belongs here, or couldn't add it. There is no transcript and no recap.",
    );
  });

  it("is marked handled and opened again by its session, for admins only", async () => {
    const form = { kind: "unused", sessionId: "s1" };
    expect((await outcome(() => actions.handle(event(DM, form)))).status).toBe(403);
    expect((await outcome(() => actions.reopen(event(DM, form)))).status).toBe(403);
    expect(db.markUnusedClipsHandled).not.toHaveBeenCalled();
    expect(db.reopenUnusedClips).not.toHaveBeenCalled();
    await actions.handle(event(ADMIN, form));
    expect(db.markUnusedClipsHandled).toHaveBeenCalledExactlyOnceWith("s1", ADMIN);
    await actions.reopen(event(ADMIN, form));
    expect(db.reopenUnusedClips).toHaveBeenCalledExactlyOnceWith("s1");
    db.listUnusedClips.mockResolvedValue([{ ...unused, handledAt: new Date(), handledBy: "Ada" }]);
    expect((await load(event(ADMIN))) as Listed).toMatchObject({
      problems: [],
      counts: { open: 0, handled: 1, all: 1 },
    });
  });
});

it("lists and counts uploads that still have no session, which nobody can mark handled", async () => {
  const waiting = [{ sessionId: "room-abc", since: new Date("2026-12-23T10:00:00Z") }];
  uploads.listStuckUploads.mockResolvedValue({ uploads: waiting, error: null });
  expect(await load(event(ADMIN))).toMatchObject({
    uploads: waiting,
    counts: { open: 1, handled: 0, all: 1 },
  });
  expect(await load(event(ADMIN, {}, "?show=handled"))).toMatchObject({ uploads: [] });
});

it("says when storage won't list the uploads, unless it is known to be away", async () => {
  const error = { kind: "refused", said: "AccessDenied" };
  uploads.listStuckUploads.mockResolvedValue({ uploads: [], error });
  expect(await load(event(ADMIN))).toMatchObject({
    uploadsError: error,
    counts: { open: 1, all: 1 },
  });
  expect(await load(event(ADMIN, {}, "?show=handled"))).toMatchObject({ uploadsError: null });
  const since = new Date();
  const outage = { error: "x", startedAt: since, checkedAt: since, endedAt: null };
  // Only an outage of reading that very bucket says the same.
  for (const [bucket, operation, shown] of [
    ["audio", "read", null],
    ["audio", "write", error],
    ["artifacts", "read", error],
    ["artifacts", "write", error],
  ] as const) {
    db.listStorageOutages.mockResolvedValue([{ ...outage, bucket, operation }]);
    expect(await load(event(ADMIN))).toMatchObject({
      uploadsError: shown,
      counts: { open: shown ? 2 : 1 },
    });
  }
});

describe("clips Libby can't delete", () => {
  const undeleted = {
    sessionId: "s1",
    segmentIds: ["id-1", "id-2", "id-3"],
    sessionTitle: "The Long Road",
    sessionNumber: 1,
    sessionStartedAt: new Date("2026-01-01T00:00:00Z"),
    sessionDir: "/recordings/guild/s1",
    campaignId: "c1",
    campaignName: "C",
    since: new Date("2026-01-01T05:00:00Z"),
    handledAt: null as Date | null,
    handledBy: null as string | null,
  };
  type Listed = { problems: Record<string, unknown>[]; counts: unknown };
  const view = async (over: Partial<typeof undeleted> = {}) => {
    db.listUndeletedClips.mockResolvedValue([{ ...undeleted, ...over }]);
    return ((await load(event(ADMIN))) as Listed).problems[0]!;
  };
  const CHECK =
    "Check that the disk on the computer Libby's Discord bot runs on isn't damaged or read-only, and that the bot is allowed to delete files in the folder below. If the bot runs in Docker, the folder is inside its container.";

  it("lists them with the folder and their ids", async () => {
    expect(await view()).toMatchObject({
      key: "undeleted:s1",
      kind: "undeleted",
      label: "Clips not deleted",
      at: undeleted.since,
      retry: null,
      folder: "/recordings/guild/s1",
      clipIds: ["id-1", "id-2", "id-3"],
      reason:
        "Libby can't delete 3 clips from this session. They may hold the voice of someone who wasn't part of the session, so she left them out, but the files are still on her disk.",
      fix: {
        text: CHECK,
        also: "Libby keeps trying, and this entry goes away once the files are gone. If they still won't go, delete the files yourself. Their names start with:",
      },
    });
  });

  it("words one clip, with its kind's own label", async () => {
    const one = await view({ segmentIds: ["id-1"] });
    expect(one.label).toBeUndefined();
    expect(one).toMatchObject({
      clipIds: ["id-1"],
      reason:
        "Libby can't delete 1 clip from this session. It may hold the voice of someone who wasn't part of the session, so she left it out, but the file is still on her disk.",
      fix: {
        text: CHECK,
        also: "Libby keeps trying, and this entry goes away once the file is gone. If it still won't go, delete the file yourself. Its name starts with:",
      },
    });
  });

  it("is marked handled and opened again by its session, for admins only", async () => {
    const form = { kind: "undeleted", sessionId: "s1" };
    expect((await outcome(() => actions.handle(event(DM, form)))).status).toBe(403);
    expect((await outcome(() => actions.reopen(event(DM, form)))).status).toBe(403);
    expect(db.markUndeletedClipsHandled).not.toHaveBeenCalled();
    expect(db.reopenUndeletedClips).not.toHaveBeenCalled();
    await actions.handle(event(ADMIN, form));
    expect(db.markUndeletedClipsHandled).toHaveBeenCalledExactlyOnceWith("s1", ADMIN);
    await actions.reopen(event(ADMIN, form));
    expect(db.reopenUndeletedClips).toHaveBeenCalledExactlyOnceWith("s1");
  });
});

it("counts trouble with the recordings folder, which nobody can mark handled", async () => {
  const problem = {
    kind: "recordings-folder",
    state: "fallback",
    since: new Date(),
    checkedAt: new Date(),
  };
  db.getRecorderProblem.mockResolvedValue(problem);
  const open = (await load(event(ADMIN)))!;
  expect(open.recordingsFolder).toEqual(problem);
  expect(open.counts).toEqual({ open: 1, handled: 0, all: 1 });
  const handled = (await load(event(ADMIN, {}, "?show=handled")))!;
  expect(handled.recordingsFolder).toBeNull();
  expect(handled.counts.handled).toBe(0);
});
