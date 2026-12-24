import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  DATABASE_ERROR: "Database error: ",
  countFailedTranscriptions: vi.fn(),
  getClipFailures: vi.fn(),
  getFailedSessionClips: vi.fn(),
  countSessionWorldChanges: vi.fn(),
  getCampaignAccess: vi.fn(),
  getCampaignDmState: vi.fn(),
  getCampaignMeta: vi.fn(),
  canFinishWithGaps: vi.fn(),
  canContinueFromClips: vi.fn(),
  countKeptTexts: vi.fn(),
  getTranscriptGapSummary: vi.fn(),
  getUnusedClips: vi.fn(),
  getFailedRegeneration: vi.fn(async () => null),
  getWorldUpdateRetry: vi.fn(async () => null),
  getLatestRunError: vi.fn(),
  getRoomProgress: vi.fn(),
  getSilentRecordings: vi.fn(),
  getSessionDeletionPlan: vi.fn(),
  canManageCampaign: vi.fn(() => true),
  getSessionDetail: vi.fn(),
  getSessionRecapLinks: vi.fn(),
  listCampaignRoster: vi.fn(),
  getSessionWorldChanges: vi.fn(),
  getWorldSummary: vi.fn(),
  countUnsplitTracks: vi.fn(),
  isAdmin: vi.fn(),
  audioLimit: vi.fn(() => ({ days: null, problem: null })),
  getAudioKept: vi.fn(async () => null),
}));
const worker = vi.hoisted(() => ({
  requestFailedTranscriptionRetry: vi.fn(),
  requestInferenceRegeneration: vi.fn(),
  requestTranscriptRegeneration: vi.fn(),
  findMissedAudio: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock("$lib/server/billing", () => ({ billing: { sponsorshipsEnabled: true } }));
vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/worker", () => worker);
vi.mock("@rainbot/storage", () => ({
  loadDetailedRecordArtifact: vi.fn(),
  loadSessionLedgerArtifact: vi.fn(),
}));
vi.mock("$lib/server/world", () => ({ toWorldLinkPages: () => [] }));

const { actions, load } = await import("./+page.server.ts");
const {
  AUDIO_MISSING_REFUSAL,
  audioStillGoneRefusal,
  roomRecordingRefusal,
  transcriptLostRefusal,
} = await import("$lib/server/session-failure");

const CAMPAIGN = "campaign-1";
const SESSION = "session-1";
const DM = "user-dm";
const PLAYER = "user-player";
const ADMIN = "user-admin";
const OUTSIDER = "user-outsider";

function access(userId: string) {
  const isAdmin = userId === ADMIN;
  const isMember = userId === DM || userId === PLAYER;
  return { isAdmin, isMember, canAccess: isAdmin || isMember };
}

function event(userId: string | null, search = "") {
  return {
    params: { id: CAMPAIGN, sessionId: SESSION },
    locals: { user: userId ? { id: userId } : null },
    url: new URL(`http://localhost/campaigns/${CAMPAIGN}/sessions/${SESSION}${search}`),
  } as never;
}

// What a SvelteKit action or load throws: an HttpError or Redirect.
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
  db.getSessionDetail.mockResolvedValue({
    id: SESSION,
    campaignId: CAMPAIGN,
    title: "The Long Road",
    status: "failed",
    startedAt: new Date("2026-01-01T00:00:00Z"),
    recap: null,
    recapSections: null,
    transcriptArtifact: { key: "transcript" },
    ledgerArtifact: null,
    detailedRecordArtifact: null,
  });
  // Site admin is the only thing that counts for retries; the DM role never does.
  db.isAdmin.mockImplementation(async (userId: string) => userId === ADMIN);
  db.getCampaignAccess.mockImplementation(async (_campaignId: string, userId: string) =>
    access(userId),
  );
  // Deleting a session is tested elsewhere (server.test.ts).
  db.getCampaignMeta.mockResolvedValue(null);
  // Not a single-mic upload.
  db.getRoomProgress.mockResolvedValue(null);
  db.getSilentRecordings.mockResolvedValue(null);
  db.countFailedTranscriptions.mockResolvedValue(2);
  db.getClipFailures.mockResolvedValue({
    retryableClips: 2,
    lostClips: 0,
    goneTracks: [],
    breakingTracks: [],
  });
  db.getFailedSessionClips.mockResolvedValue({
    retryable: 2,
    late: 0,
    transcribed: 1,
    silent: 0,
    unsplit: 0,
    unsaved: 0,
    gone: 0,
    start: "never",
  });
  db.canFinishWithGaps.mockResolvedValue(false);
  db.canContinueFromClips.mockResolvedValue(false);
  db.countKeptTexts.mockResolvedValue(0);
  db.getUnusedClips.mockResolvedValue(null);
  db.getTranscriptGapSummary.mockResolvedValue({
    clips: 0,
    seconds: 0,
    unknownLength: 0,
    goneTracks: [],
    unread: 0,
    breakingTracks: 0,
  });
  db.getLatestRunError.mockResolvedValue(
    "Processing exhausted its retry limit: No model is set for Recaps and world.",
  );
  db.countSessionWorldChanges.mockResolvedValue(0);
  db.getSessionRecapLinks.mockResolvedValue([]);
  db.listCampaignRoster.mockResolvedValue([]);
  db.getSessionWorldChanges.mockResolvedValue([]);
  db.getWorldSummary.mockResolvedValue([]);
  db.countUnsplitTracks.mockResolvedValue(0);
});

const ACTIONS = [
  ["regenerate", worker.requestInferenceRegeneration, "recap"],
  ["regenerateTranscript", worker.requestTranscriptRegeneration, "transcript"],
  ["retryFailedTranscriptions", worker.requestFailedTranscriptionRetry, "transcript"],
] as const;

describe.each(ACTIONS)("the %s action", (name, request, tab) => {
  const action = actions[name] as (event: never) => Promise<unknown>;

  it("lets a site admin run it", async () => {
    const result = await outcome(() => action(event(ADMIN)));
    expect(result.status).toBe(303);
    expect(result.location).toContain(`tab=${tab}`);
    expect(request.mock.calls[0]![0]).toBe(SESSION);
  });

  it.each([DM, PLAYER, OUTSIDER])("refuses %s", async (userId) => {
    expect(await outcome(() => action(event(userId)))).toEqual({ status: 403 });
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a signed-out visitor", async () => {
    expect(await outcome(() => action(event(null)))).toEqual({ status: 401 });
    expect(request).not.toHaveBeenCalled();
  });
});

it("doesn't regenerate the recap of a session whose transcript has no lines", async () => {
  const session = await db.getSessionDetail();
  db.getSessionDetail.mockResolvedValue({ ...session, status: "done", nothingToRecap: true });
  expect(await outcome(() => actions.regenerate(event(ADMIN)))).toEqual({ status: 409 });
  expect(worker.requestInferenceRegeneration).not.toHaveBeenCalled();
});

it("keeps the transcript while some of the audio is missing", async () => {
  worker.requestTranscriptRegeneration.mockResolvedValueOnce("audio-missing");
  expect(await (actions.regenerateTranscript as (event: never) => unknown)(event(ADMIN))).toEqual(
    expect.objectContaining({ status: 409, data: { message: AUDIO_MISSING_REFUSAL } }),
  );
  expect(worker.requestTranscriptRegeneration).toHaveBeenCalledWith(SESSION, { key: "transcript" });
});

it("keeps the recap when a lost transcript can't be put together again", async () => {
  worker.requestTranscriptRegeneration.mockResolvedValueOnce("transcript-lost");
  const message =
    "This session's transcript file is damaged or missing. For some clips Libby has neither the audio nor the text any more, so she can't put it together again.";
  expect(await (actions.regenerateTranscript as (event: never) => unknown)(event(ADMIN))).toEqual(
    expect.objectContaining({
      status: 409,
      data: { message: expect.stringContaining(message) },
    }),
  );
  expect(transcriptLostRefusal(true)).toBe(`${message} The recap stays as it is.`);
  expect(transcriptLostRefusal(false)).toBe(message);
});

describe("running a session again whose audio was gone", () => {
  const press = (name: "retryFailedTranscriptions" | "regenerateTranscript") =>
    (actions[name] as (event: never) => Promise<unknown>)(event(ADMIN));
  const starts = {
    retryFailedTranscriptions: worker.requestFailedTranscriptionRetry,
    regenerateTranscript: worker.requestTranscriptRegeneration,
  };

  it.each(["retryFailedTranscriptions", "regenerateTranscript"] as const)(
    "asks storage first: %s",
    async (name) => {
      const session = await db.getSessionDetail(SESSION);
      db.getSessionDetail.mockResolvedValue({ ...session, status: "failed" });
      worker.findMissedAudio.mockResolvedValueOnce("session");
      expect(await press(name)).toMatchObject({
        status: 409,
        data: { message: audioStillGoneRefusal("session") },
      });
      expect(worker.findMissedAudio).toHaveBeenCalledWith(SESSION);
      expect(starts[name]).not.toHaveBeenCalled();

      expect(await outcome(() => press(name))).toMatchObject({ status: 303 });
      expect(starts[name]).toHaveBeenCalledTimes(1);
    },
  );
});

describe("running a recording of the table again", () => {
  const again = () =>
    (actions.regenerateTranscript as (event: never) => Promise<unknown>)(event(ADMIN));

  it("refuses when that can't help", async () => {
    const error = "Libby couldn't read the recording uploaded for this session.";
    db.getLatestRunError.mockResolvedValue(error);
    expect(await again()).toMatchObject({
      status: 409,
      data: { message: roomRecordingRefusal(error) },
    });
    expect(worker.requestTranscriptRegeneration).not.toHaveBeenCalled();
  });

  it("says so when another admin was first", async () => {
    worker.requestTranscriptRegeneration.mockRejectedValueOnce(
      new Error(`Session ${SESSION} is already being processed`),
    );
    expect(await outcome(again)).toEqual({ status: 409 });
  });

  it("isn't found once somebody deleted it", async () => {
    worker.requestTranscriptRegeneration.mockRejectedValueOnce(
      new Error(`Session ${SESSION} was not found`),
    );
    expect(await outcome(again)).toEqual({ status: 404 });
  });

  it("refuses while Libby is still finding the voices", async () => {
    db.getSessionDetail.mockResolvedValue({
      id: SESSION,
      campaignId: CAMPAIGN,
      status: "detecting",
    });
    expect(await outcome(again)).toEqual({ status: 409 });
    expect(worker.requestTranscriptRegeneration).not.toHaveBeenCalled();
  });
});

it("transcribes a session again of which only clips without words are saved", async () => {
  const again = () =>
    (actions.regenerateTranscript as (event: never) => Promise<unknown>)(event(ADMIN));
  const clips = await db.getFailedSessionClips();
  // The transcription service may have been broken.
  const silent = { ...clips, retryable: 0, transcribed: 0, silent: 1, unsaved: 1 };
  for (const lost of [{}, { gone: 1 }, { unread: 1, read: 1 }]) {
    db.getFailedSessionClips.mockResolvedValue({ ...silent, ...lost });
    expect(await outcome(again)).toMatchObject({ status: 303 });
  }
});

it("doesn't call an upload Libby can't read unsaved", async () => {
  const clips = await db.getFailedSessionClips();
  const unread = { ...clips, retryable: 0, transcribed: 0, unsaved: 2, unread: 2, read: 0 };
  db.getFailedSessionClips.mockResolvedValue(unread);
  const again = () =>
    (actions.regenerateTranscript as (event: never) => Promise<unknown>)(event(ADMIN));
  expect(await again()).toMatchObject({
    status: 409,
    data: { message: "Libby couldn't read any of the recordings uploaded for this session." },
  });
  expect(worker.requestTranscriptRegeneration).not.toHaveBeenCalled();
  // One that storage didn't have may be back.
  db.getFailedSessionClips.mockResolvedValue({ ...unread, unsplit: 1 });
  expect(await outcome(again)).toMatchObject({ status: 303 });
});

it("refuses to regenerate a transcript when no audio is saved", async () => {
  worker.requestTranscriptRegeneration.mockRejectedValue(
    new Error(`Session ${SESSION} has no recorded audio metadata`),
  );
  const result = await (actions.regenerateTranscript as (event: never) => Promise<unknown>)(
    event(ADMIN),
  );
  expect(result).toMatchObject({
    status: 409,
    data: { message: "Libby has no saved audio from this session to transcribe." },
  });
});

describe("where to end a wait for billing", () => {
  const paused = {
    dm: { id: DM, username: "Morgan" },
    trial: { limit: 0, used: 0, remaining: 0 },
    onTrial: false,
    canRun: false,
    pausedFor: { reason: "subscription_ended", action: "renew" },
  };
  const linkFor = async (userId: string) =>
    ((await load(event(userId))) as { billingLink: unknown }).billingLink;

  beforeEach(async () => {
    const session = await db.getSessionDetail(SESSION);
    db.getSessionDetail.mockResolvedValue({
      ...session,
      status: "transcribing",
      waitingFor: "billing",
    });
    db.getCampaignDmState.mockResolvedValue(paused);
  });

  it("is Renew for the DM and a sponsorship for a player", async () => {
    expect(await linkFor(DM)).toEqual({ href: "/run-a-game", label: "Renew your subscription" });
    expect(await linkFor(PLAYER)).toEqual({
      href: `/campaigns/${CAMPAIGN}/sponsor`,
      label: "Sponsor Morgan's table",
    });
  });

  it("tells site admins why, and nobody else", async () => {
    const adminFor = async (userId: string) =>
      ((await load(event(userId))) as { billingAdmin: unknown }).billingAdmin;
    expect(await adminFor(ADMIN)).toEqual({
      why: "Morgan's subscription has ended.",
      dmName: "Morgan",
    });
    expect(await adminFor(DM)).toBeNull();
    expect(await adminFor(PLAYER)).toBeNull();
    db.getCampaignDmState.mockResolvedValue({
      ...paused,
      dm: null,
      pausedFor: { reason: null, action: "subscribe" },
    });
    expect(await adminFor(ADMIN)).toEqual({ why: null, dmName: null });
    // Billing is active and the session only waits its turn.
    db.getCampaignDmState.mockResolvedValue({ ...paused, canRun: true, pausedFor: null });
    expect(await adminFor(ADMIN)).toBeNull();
  });

  it("is nothing while billing is active, or can't be read", async () => {
    db.getCampaignDmState.mockResolvedValue({ ...paused, canRun: true, pausedFor: null });
    expect(await linkFor(DM)).toBeNull();
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.getCampaignDmState.mockRejectedValue(new Error("db down"));
    expect(await linkFor(DM)).toBeNull();
  });
});

describe("the session page", () => {
  async function loaded(userId: string) {
    return (await load(event(userId))) as {
      canRegenerate: boolean;
      canRegenerateTranscript: boolean;
      failedTranscriptions: number;
      unsplitTracksConfirm: string;
      failure: {
        reason: string;
        next: string | null;
        fix: { text: string; href: string | null } | null;
        recoverable: boolean;
        detail: string | null;
      } | null;
    };
  }

  it("shows a site admin what to fix, the run-again action and the raw error", async () => {
    const page = await loaded(ADMIN);
    expect(page).toMatchObject({
      canRegenerate: true,
      failedTranscriptions: 2,
    });
    expect(page.failure).toEqual({
      reason: expect.stringMatching(/^Libby doesn't have an AI model/),
      next: "Libby is aware of this and looking into it.",
      summary: "Libby has no AI model for recaps",
      fix: { text: "Pick a model for recaps.", href: "/admin/ai", label: "AI providers" },
      recoverable: true,
      detail: "Processing exhausted its retry limit: No model is set for Recaps and world.",
    });
  });

  it("shows the DM and players the same panel: the reason and what happens next", async () => {
    const dm = await loaded(DM);
    const player = await loaded(PLAYER);
    for (const page of [dm, player]) {
      expect(page).toMatchObject({ canRegenerate: false, failedTranscriptions: 0 });
      expect(page.failure).toMatchObject({
        reason: expect.stringMatching(/^Libby doesn't have an AI model/),
        next: "Libby is aware of this and looking into it.",
        fix: null,
        detail: null,
      });
    }
    expect(dm.failure).toEqual(player.failure);
  });

  it.each([DM, PLAYER])(
    "tells %s nothing can be retried when no clip has saved audio",
    async (userId) => {
      db.getLatestRunError.mockResolvedValue("No clip could be transcribed");
      db.countFailedTranscriptions.mockResolvedValue(0);
      db.getClipFailures.mockResolvedValue({
        retryableClips: 0,
        lostClips: 4,
        goneTracks: [],
        breakingTracks: [],
      });
      db.getFailedSessionClips.mockResolvedValue({
        retryable: 0,
        late: 0,
        transcribed: 0,
        silent: 0,
        unsplit: 0,
        gone: 0,
        unsaved: 3,
        start: "never",
      });
      expect((await loaded(userId)).failure).toMatchObject({
        reason: "Libby couldn't save this session's audio in time to transcribe it.",
        recoverable: false,
      });
    },
  );

  it("offers another run, and claims no lost audio, when the conversion broke on every track", async () => {
    db.getLatestRunError.mockResolvedValue("No clip could be transcribed");
    db.countFailedTranscriptions.mockResolvedValue(0);
    db.countUnsplitTracks.mockResolvedValue(1);
    db.getClipFailures.mockResolvedValue({
      retryableClips: 0,
      lostClips: 0,
      goneTracks: [],
      breakingTracks: [{ username: "Pip", place: 1, of: 1 }],
    });
    const reason =
      "Libby couldn't transcribe any of this session's audio. She couldn't prepare 1 of the uploaded recordings for transcribing.";
    const admin = await loaded(ADMIN);
    expect(admin.failure).toMatchObject({ reason, recoverable: true });
    // It never had a recap.
    expect(admin.unsplitTracksConfirm).toMatch(
      /^Libby tries to convert Pip's recording again\. .* writes the recap and title\. What/,
    );
    const detail = await db.getSessionDetail(SESSION);
    db.getSessionDetail.mockResolvedValue({ ...detail, recap: "The bell rang." });
    expect((await loaded(ADMIN)).unsplitTracksConfirm).toMatch(
      /^Libby tries to convert Pip's recording again\. .* writes the recap and title again\. What/,
    );
    db.getSessionDetail.mockResolvedValue(detail);
    // Whose recording it is, is for the admin.
    expect((await loaded(PLAYER)).failure).toMatchObject({ reason, fix: null });
  });

  it("tells of recordings the conversion broke on in a finished session", async () => {
    db.getSessionDetail.mockResolvedValue({
      ...(await db.getSessionDetail(SESSION)),
      status: "done",
    });
    const gaps = {
      clips: 0,
      seconds: 0,
      unknownLength: 0,
      unread: 0,
      goneTracks: [],
      breakingTracks: 1,
    };
    db.getTranscriptGapSummary.mockResolvedValue(gaps);
    expect(await loaded(PLAYER)).toMatchObject({ transcriptGaps: gaps });
    db.getTranscriptGapSummary.mockResolvedValue({ ...gaps, breakingTracks: 0 });
    expect(await loaded(PLAYER)).toMatchObject({ transcriptGaps: null });
  });

  it("offers an admin no run while nothing is saved, whatever failed, and one once a clip is", async () => {
    db.getLatestRunError.mockResolvedValue("Session could not be recovered after a restart: boom");
    db.countFailedTranscriptions.mockResolvedValue(0);
    const clips = {
      retryable: 0,
      late: 0,
      transcribed: 0,
      silent: 0,
      unsplit: 0,
      gone: 0,
      unsaved: 2,
      start: "never",
    };
    db.getFailedSessionClips.mockResolvedValue(clips);
    expect(await loaded(ADMIN)).toMatchObject({
      canRegenerateTranscript: false,
      failure: { recoverable: false },
    });

    db.countFailedTranscriptions.mockResolvedValue(1);
    db.getFailedSessionClips.mockResolvedValue({ ...clips, retryable: 1, late: 1, unsaved: 1 });
    expect(await loaded(ADMIN)).toMatchObject({
      canRegenerateTranscript: true,
      failedTranscriptions: 1,
      failure: { recoverable: true },
    });
  });

  it("lets an admin run it again when no clip was transcribed but some have audio", async () => {
    db.getLatestRunError.mockResolvedValue("No clip could be transcribed");
    expect((await loaded(ADMIN)).failure).toMatchObject({
      fix: { href: "/admin/ai" },
      recoverable: true,
    });
  });

  it.each(
    [DM, PLAYER, ADMIN].flatMap((userId) =>
      (["transcription_unreachable", "recaps_busy"] as const).map((reason) => [userId, reason]),
    ),
  )("shows %s no failure panel for a session held for a provider (%s)", async (userId, reason) => {
    const failed = await db.getSessionDetail(SESSION);
    db.getSessionDetail.mockResolvedValue({
      ...failed,
      status: "transcribing",
      waitingFor: reason,
    });
    const page = (await load(event(userId))) as {
      failure: unknown;
      session: { waitingFor: string | null };
    };
    expect(page.failure).toBeNull();
    expect(page.session.waitingFor).toBe(reason);
    expect(db.getLatestRunError).not.toHaveBeenCalled();
  });

  it("tells everyone when only an uploaded recording is missing from the transcript", async () => {
    db.getSessionDetail.mockResolvedValue({
      ...(await db.getSessionDetail(SESSION)),
      status: "done",
    });
    const gaps = {
      clips: 0,
      seconds: 0,
      unknownLength: 0,
      unread: 0,
      goneTracks: [],
      breakingTracks: 0,
    };
    const shown = async () =>
      ((await load(event(PLAYER))) as { transcriptGaps: unknown }).transcriptGaps;
    db.getTranscriptGapSummary.mockResolvedValue({ ...gaps, unread: 1 });
    expect(await shown()).toEqual({ ...gaps, unread: 1 });
    db.getTranscriptGapSummary.mockResolvedValue({ ...gaps, unread: 0 });
    expect(await shown()).toBeNull();
  });

  it("offers an admin one Run again for tracks Libby didn't cut", async () => {
    db.countUnsplitTracks.mockResolvedValue(1);
    db.getLatestRunError.mockResolvedValue(
      "Libby couldn't cut a player's recording into lines after several tries.",
    );
    const page = await loaded(ADMIN);
    expect(page.failure).toMatchObject({ recoverable: true });
    expect(page).toMatchObject({ unsplitTracks: true, canRegenerateTranscript: false });
    // Other failures offer Regenerate transcript too.
    db.countUnsplitTracks.mockResolvedValue(0);
    db.getLatestRunError.mockResolvedValue("No clip could be transcribed");
    expect(await loaded(ADMIN)).toMatchObject({
      unsplitTracks: false,
      canRegenerateTranscript: true,
      failedTranscriptions: 2,
    });
  });

  it.each([
    ["some clip has words", { clipsWithWords: 1 }, true],
    ["a failed clip may work now", { retryableClips: 2, notFoundClips: 1 }, true],
    ["there are only silent clips", {}, false],
    ["the failed clips' audio is gone too", { retryableClips: 2, notFoundClips: 2 }, false],
  ])(
    "promises a recap without the track that is gone only when %s",
    async (_when, clips, writes) => {
      db.countUnsplitTracks.mockResolvedValue(1);
      // True of silent clips too.
      db.canContinueFromClips.mockResolvedValue(true);
      db.getClipFailures.mockResolvedValue({
        retryableClips: 0,
        notFoundClips: 0,
        clipsWithWords: 0,
        lostClips: 0,
        goneTracks: [{ username: "Pip", player: "track-02", hasMore: false }],
        breakingTracks: [],
        ...clips,
      });
      const { unsplitTracksConfirm } = await loaded(ADMIN);
      expect(unsplitTracksConfirm).toContain(
        writes
          ? "Pip's recording again, transcribes what's missing, and writes the recap"
          : "Pip's recording again. If it's back, she transcribes it",
      );
    },
  );

  it.each([
    [0, true],
    [1, false],
  ])(
    "asks about clips without words that a run listens to again (%s with words)",
    async (transcribed, asked) => {
      db.countUnsplitTracks.mockResolvedValue(1);
      const clips = await db.getFailedSessionClips();
      db.getFailedSessionClips.mockResolvedValue({ ...clips, silent: 1, transcribed, unsplit: 1 });
      const { unsplitTracksConfirm } = await loaded(ADMIN);
      expect(unsplitTracksConfirm.includes("listens again to the clip in which")).toBe(asked);
    },
  );

  it("has no failure for a finished session", async () => {
    const failed = await db.getSessionDetail(SESSION);
    db.getSessionDetail.mockResolvedValue({ ...failed, status: "done" });
    expect((await loaded(DM)).failure).toBeNull();
    expect(db.getLatestRunError).not.toHaveBeenCalled();
  });
});

it("tells the gaps of a finished session also while its clips are transcribed again", async () => {
  // Not what this is about.
  vi.spyOn(console, "error").mockImplementation(() => {});
  db.getCampaignDmState.mockRejectedValue(new Error("no billing here"));
  const gaps = {
    clips: 2,
    seconds: 60,
    unknownLength: 0,
    unread: 0,
    goneTracks: [],
    breakingTracks: 0,
  };
  db.getTranscriptGapSummary.mockResolvedValue(gaps);
  db.getSessionDetail.mockResolvedValue({
    ...(await db.getSessionDetail()),
    status: "done",
    regeneration: { kind: "retranscription", step: "transcribing", startedAt: new Date() },
  });
  expect(await load(event(PLAYER))).toMatchObject({ transcriptGaps: gaps });
});

describe("clips Libby couldn't use", () => {
  const unusedFor = async (userId: string | null, session: Record<string, unknown>) => {
    db.getSessionDetail.mockResolvedValue({ ...(await db.getSessionDetail()), ...session });
    return ((await load(event(userId))) as { unusedClips: unknown }).unusedClips;
  };

  it("are counted for everyone who can view the session, and nobody else", async () => {
    db.getUnusedClips.mockResolvedValue(3);
    for (const userId of [ADMIN, DM, PLAYER]) {
      expect(await unusedFor(userId, { status: "done" })).toBe(3);
    }
    expect(await unusedFor(null, { status: "done" })).toBeNull();
  });

  it("are counted for a failed session too, whatever it has", async () => {
    db.getUnusedClips.mockResolvedValue(3);
    for (const transcriptHasLines of [true, false]) {
      expect(await unusedFor(PLAYER, { transcriptHasLines })).toBe(3);
    }
  });

  it("aren't asked for while Libby is still at it", async () => {
    db.getUnusedClips.mockResolvedValue(3);
    // Not what this is about.
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.getCampaignDmState.mockRejectedValue(new Error("no billing here"));
    expect(await unusedFor(PLAYER, { status: "transcribing" })).toBeNull();
    expect(db.getUnusedClips).not.toHaveBeenCalled();
  });
});

describe("files in which Libby couldn't hear anyone", () => {
  const silent = {
    total: 2,
    players: [{ username: "Morgan", silent: 1, of: 1 }],
    nobody: false,
    tookTrialSlot: true,
  };
  const loaded = async (userId: string) =>
    (await load(event(userId))) as { silentRecordings: unknown; silentAdvice: string | null };

  beforeEach(() => {
    db.getSilentRecordings.mockResolvedValue(silent);
    db.getCampaignMeta.mockResolvedValue({ id: CAMPAIGN });
    db.canManageCampaign.mockImplementation(
      ((_meta: unknown, user: { id: string }) => user.id !== PLAYER) as never,
    );
    db.getSessionDeletionPlan.mockResolvedValue({
      refusal: null,
      unrecapped: null,
      rollback: null,
    });
    db.getCampaignDmState.mockResolvedValue({ canRun: true, onTrial: false, pausedFor: null });
  });

  it("names them to everyone, and none when she heard someone in each", async () => {
    for (const user of [DM, PLAYER, ADMIN]) {
      expect((await loaded(user)).silentRecordings).toEqual(silent);
    }
    db.getSilentRecordings.mockResolvedValue({
      total: 2,
      players: [],
      nobody: false,
      tookTrialSlot: true,
    });
    expect(await loaded(DM)).toMatchObject({ silentRecordings: null, silentAdvice: null });
  });

  it("isn't in the public page's data", async () => {
    const shared = await load(event(null));
    expect(shared).toMatchObject({ silentRecordings: null, silentAdvice: null });
    expect(JSON.stringify(shared)).not.toContain("Morgan");
  });

  it("says how to upload them again only to those who can upload and delete", async () => {
    expect((await loaded(DM)).silentAdvice).toMatch(/^Play the file .* everything again\.$/);
    expect((await loaded(PLAYER)).silentAdvice).toBeNull();
    // A site admin outside the campaign can't upload to it.
    expect((await loaded(ADMIN)).silentAdvice).toBeNull();
  });

  it("says it only while the session can be deleted", async () => {
    db.getSessionDeletionPlan.mockResolvedValue({ refusal: "Libby is still working on this." });
    expect((await loaded(DM)).silentAdvice).toBeNull();
  });

  it("says that it uses a free trial session, and nothing when it would only wait", async () => {
    db.getCampaignDmState.mockResolvedValue({ canRun: true, onTrial: true, pausedFor: null });
    expect((await loaded(DM)).silentAdvice).toContain("uses another free trial session.");
    db.getCampaignDmState.mockResolvedValue({ canRun: false, onTrial: false, pausedFor: null });
    expect((await loaded(DM)).silentAdvice).toBeNull();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    db.getCampaignDmState.mockRejectedValue(new Error("db down"));
    expect(await loaded(DM)).toMatchObject({ silentRecordings: silent, silentAdvice: null });
    logged.mockRestore();
  });
});
