import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionDetail } from "@rainbot/db";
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
} from "../../../../../test/campaign-access.ts";
import { outcome, routeEvent, type Outcome } from "../../../../../test/route.ts";

// Who may see a session, its transcript, and run the admin-only reprocessing
// actions. The transcript event stream has its own tests in transcript/events.

const SESSION = "55555555-5555-4555-8555-555555555555";

const session = vi.hoisted(() => ({ current: null as SessionDetail | null }));

vi.mock("$lib/server/billing", () => ({ billing: { sponsorshipsEnabled: true } }));
vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../../../test/campaign-access.ts");
  return {
    ...actual,
    ...accessQueries,
    getSessionDetail: vi.fn(async (id: string) =>
      session.current?.id === id ? session.current : null,
    ),
    getCampaignCast: vi.fn(async () => []),
    countUnsplitTracks: vi.fn(async () => 0),
    listWorldSessions: vi.fn(async () => [
      { id: SESSION, number: 1, title: "Into the stacks", startedAt: new Date(0) },
    ]),
    getWorldSummary: vi.fn(async () => []),
    getSessionRecapLinks: vi.fn(async () => []),
    listCampaignRoster: vi.fn(async () => ["dm", "player"]),
    getSessionWorldChanges: vi.fn(async () => []),
    countSessionWorldChanges: vi.fn(async () => 0),
    countFailedTranscriptions: vi.fn(async () => 0),
    getClipFailures: vi.fn(async () => undefined),
    getFailedSessionClips: vi.fn(async () => ({
      retryable: 0,
      late: 0,
      transcribed: 0,
      silent: 0,
      unsplit: 0,
      gone: 0,
      unsaved: 0,
      start: "never",
    })),
    canFinishWithGaps: vi.fn(async () => false),
    canContinueFromClips: vi.fn(async () => false),
    countKeptTexts: vi.fn(async () => 0),
    getFailedRegeneration: vi.fn(async () => null),
    getTranscriptGapSummary: vi.fn(async () => null),
    getUnusedClips: vi.fn(async () => null),
    getWorldUpdateRetry: vi.fn(async () => "available"),
    getWorldUpdateAfterRegeneration: vi.fn(async () => null),
    listSpellingFixes: vi.fn(async () => []),
    getSessionDeletionPlan: vi.fn(async () => ({ refusal: null, rollback: null })),
    getRoomProgress: vi.fn(async () => null),
    getSilentRecordings: vi.fn(async () => null),
  };
});

vi.mock("@rainbot/worker", () => ({
  requestInferenceRegeneration: vi.fn(async () => {}),
  requestTranscriptRegeneration: vi.fn(async () => {}),
  findMissedAudio: vi.fn(async () => null),
  requestFailedTranscriptionRetry: vi.fn(async () => {}),
  requestWorldUpdateRetry: vi.fn(async () => ({ kind: "queued", campaignId: "campaign" })),
}));

vi.mock("@rainbot/storage", () => ({
  loadDetailedRecordArtifact: vi.fn(async () => null),
  loadSessionLedgerArtifact: vi.fn(async () => null),
  loadTranscriptArtifact: vi.fn(async () => null),
}));

vi.mock("$lib/server/transcript-lines", async (importOriginal) => ({
  ...(await importOriginal<typeof import("$lib/server/transcript-lines")>()),
  sessionTranscriptLines: vi.fn(async () => ({
    lines: [
      {
        id: "line-1",
        timestamp: "2026-01-01T00:00:00.000Z",
        userId: PLAYER,
        speaker: PLAYER,
        characterName: null,
        text: "We open the sealed door.",
      },
    ],
    live: false,
    cursor: null,
  })),
}));

const worker = await import("@rainbot/worker");
const page = await import("./+page.server.ts");
const layout = await import("./+layout.server.ts");
const lines = await import("./transcript/lines/+server.ts");
const search = await import("./transcript/search/+server.ts");

const BASE = `http://localhost/campaigns/${CAMPAIGN}/sessions/${SESSION}`;

function call(
  handler: (event: never) => unknown,
  user: string | null,
  { campaign = CAMPAIGN, url = BASE } = {},
): Promise<Outcome> {
  return outcome(() =>
    handler(
      routeEvent(handler, { user, url, params: { id: campaign, sessionId: SESSION } }) as never,
    ),
  );
}

const REGENERATION = {
  kind: "inference",
  step: "summarizing",
  startedAt: new Date("2026-01-02T00:00:00Z"),
} as const;

function sessionRow(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: SESSION,
    campaignId: CAMPAIGN,
    title: "Into the stacks",
    status: "done",
    startedAt: new Date("2026-01-01T00:00:00Z"),
    endedAt: new Date("2026-01-01T03:00:00Z"),
    transcriptArtifact: { bucket: "artifacts", objectKey: "t.json" } as never,
    detailedRecordArtifact: null,
    ledgerArtifact: null,
    recap: "The party found the **drowned index**.",
    recapSections: null,
    waitingFor: null,
    stalled: false,
    worldStalled: false,
    recordingDoubt: null,
    audioKept: null,
    regeneration: null,
    recapNamesBehind: false,
    recapLeftOut: 0,
    recordLeftOut: 0,
    worldLeftOut: 0,
    recapRenamed: false,
    notesWithheld: false,
    nothingToRecap: false,
    transcriptHasLines: true,
    everyoneLeftOut: false,
    laterInWorld: false,
    ...overrides,
  };
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.clearAllMocks();
  session.current = sessionRow();
});

const memberEndpoints = [
  { name: "transcript lines", handler: lines.GET },
  { name: "transcript search", handler: search.GET, url: `${BASE}/transcript/search?q=door` },
];

describe.each(memberEndpoints)("$name", ({ handler, url }) => {
  it.each([DM, PLAYER, ADMIN])("answers %s", async (user) => {
    expect((await call(handler, user, { url })).kind).toBe("ok");
  });

  it.each([OUTSIDER, REMOVED])("refuses %s", async (user) => {
    expect(await call(handler, user, { url })).toMatchObject({ kind: "error", status: 403 });
  });

  it("needs a login", async () => {
    expect(await call(handler, null, { url })).toMatchObject({ kind: "error", status: 401 });
  });

  it("is a 404 when the session belongs to another campaign", async () => {
    // A member of the other campaign can't read this session through it.
    session.current = sessionRow({ campaignId: CAMPAIGN });
    expect(await call(handler, OUTSIDER, { campaign: OTHER_CAMPAIGN, url })).toMatchObject({
      kind: "error",
      status: 404,
    });
  });
});

describe("session page", () => {
  it("shows a signed-out visitor only the public preview", async () => {
    const result = await call(page.load, null);
    const data = (result as { value: Record<string, unknown> }).value;
    expect(data.canViewDetails).toBe(false);
    expect(data.world).toBeNull();
    expect(data.session).toMatchObject({ recap: null, recapSections: null });
    expect(data.roster).toEqual([]);
    // The preview is plain text, for link unfurls.
    expect(data.preview).toEqual({
      title: "Into the stacks",
      description: "The party found the drowned index .",
    });
  });

  it.each([DM, PLAYER, ADMIN])("shows %s the whole session", async (user) => {
    const result = await call(page.load, user);
    const data = (result as { value: Record<string, unknown> }).value;
    expect(data.canViewDetails).toBe(true);
    expect(data.session).toMatchObject({ recap: "The party found the **drowned index**." });
  });

  it.each([OUTSIDER, REMOVED])("refuses %s", async (user) => {
    expect(await call(page.load, user)).toMatchObject({ kind: "error", status: 403 });
  });

  it("offers reprocessing to site admins only, not to the DM", async () => {
    const canRegenerate = async (user: string) =>
      ((await call(page.load, user)) as { value: { canRegenerate: boolean } }).value.canRegenerate;
    expect(await canRegenerate(ADMIN)).toBe(true);
    expect(await canRegenerate(DM)).toBe(false);
    expect(await canRegenerate(PLAYER)).toBe(false);
  });

  it("tells site admins only that a regeneration failed", async () => {
    const db = await import("@rainbot/db");
    vi.mocked(db.getFailedRegeneration).mockResolvedValue({
      kind: "inference",
      error: "The recap model is unreachable",
      finishedAt: new Date(0),
    });
    const failedRegeneration = async (user: string) =>
      ((await call(page.load, user)) as { value: { failedRegeneration: unknown } }).value
        .failedRegeneration;
    expect(await failedRegeneration(ADMIN)).toEqual({ kind: "inference" });
    expect(await failedRegeneration(DM)).toBeNull();
    expect(await failedRegeneration(PLAYER)).toBeNull();
  });

  it.each([DM, PLAYER])(
    "shows %s the recap of a finished session while it is regenerated",
    async (user) => {
      session.current = sessionRow({
        status: "done",
        waitingFor: "recaps_unreachable",
        regeneration: REGENERATION,
      });
      const data = ((await call(page.load, user)) as { value: Record<string, unknown> }).value;
      expect(data.session).toMatchObject({
        status: "done",
        recap: "The party found the **drowned index**.",
        waitingFor: "recaps_unreachable",
        regeneration: REGENERATION,
      });
    },
  );

  it("offers deleting the session to the DM and site admins, not to players", async () => {
    const canDelete = async (user: string) =>
      ((await call(page.load, user)) as { value: { canDelete: boolean } }).value.canDelete;
    expect(await canDelete(ADMIN)).toBe(true);
    expect(await canDelete(DM)).toBe(true);
    expect(await canDelete(PLAYER)).toBe(false);
  });

  it("is a 404 through another campaign's URL", async () => {
    expect(await call(page.load, OUTSIDER, { campaign: OTHER_CAMPAIGN })).toMatchObject({
      kind: "error",
      status: 404,
    });
  });
});

describe("session header", () => {
  it("names the neighbours to members", async () => {
    const result = (await call(layout.load, PLAYER)) as { value: { sequence: unknown } };
    expect(result.value.sequence).toMatchObject({
      campaignName: "The Sunken Library",
      number: 1,
    });
  });

  it.each([null, OUTSIDER, REMOVED])("tells %s nothing", async (user) => {
    expect(await call(layout.load, user)).toEqual({ kind: "ok", value: { sequence: null } });
  });
});

const NOTES_WITHHELD = "Libby won't add this session to the world until its recap is rewritten.";

// The World changes tab of a session whose world update failed, while a run
// regenerates it: the run puts the update back itself when it can.
describe("failed world update during a regeneration", () => {
  const WORLD_TAB = `${BASE}?tab=world`;
  const PLAIN =
    "Libby couldn't add this session to the world. Libby is aware of this and looking into it. This session's recap and transcript are safe.";
  const TOO_LATE =
    "Libby couldn't add this session to the world, and a later session has been added since, so she can't add it any more. This session's recap and transcript are safe.";
  const TRY_AGAIN =
    "Libby couldn't add this session to the world. Libby will try again once she finishes rewriting the recap.";

  async function notes(user: string) {
    const { value } = (await call(page.load, user, { url: WORLD_TAB })) as {
      value: { failedWorldNote: string; worldRetryNote: string | null };
    };
    return { failed: value.failedWorldNote, admin: value.worldRetryNote };
  }

  beforeEach(async () => {
    const db = await import("@rainbot/db");
    vi.mocked(db.getSessionWorldChanges).mockResolvedValue({
      status: "failed",
      report: null,
      pages: [],
      tooLate: false,
      hasNotes: true,
    });
  });

  afterEach(async () => {
    const db = await import("@rainbot/db");
    vi.mocked(db.getSessionWorldChanges).mockResolvedValue([] as never);
    vi.mocked(db.getWorldUpdateAfterRegeneration).mockResolvedValue(null);
  });

  it("offers admins no retry while the notes are withheld, and says why", async () => {
    const db = await import("@rainbot/db");
    vi.mocked(db.getWorldUpdateRetry).mockResolvedValueOnce("notes-withheld");
    session.current = sessionRow({ status: "done", regeneration: null });
    expect(await call(page.load, ADMIN, { url: WORLD_TAB })).toMatchObject({
      value: { canRetryWorldUpdate: false, worldRetryNote: NOTES_WITHHELD },
    });
    expect(await notes(PLAYER)).toEqual({ failed: PLAIN, admin: null });
    vi.mocked(db.getWorldUpdateRetry).mockResolvedValueOnce("notes-withheld");
    session.current = sessionRow({ status: "done", regeneration: null, recap: null });
    expect(await call(page.load, ADMIN, { url: WORLD_TAB })).toMatchObject({
      value: { worldRetryNote: NOTES_WITHHELD.replace("rewritten", "written") },
    });
  });

  it("promises a retry to everyone while no later session is in the world", async () => {
    const db = await import("@rainbot/db");
    vi.mocked(db.getWorldUpdateAfterRegeneration).mockResolvedValue("available");
    session.current = sessionRow({ status: "done", regeneration: REGENERATION });

    expect(await notes(PLAYER)).toEqual({ failed: TRY_AGAIN, admin: null });
    expect(await notes(DM)).toEqual({ failed: TRY_AGAIN, admin: null });
    expect(await notes(ADMIN)).toEqual({
      failed: TRY_AGAIN,
      admin: "Libby will add this session to the world once the regeneration finishes.",
    });
  });

  it.each([
    ["while it is regenerated", REGENERATION],
    ["with nothing running", null],
  ])("says once, to everyone, that a later session keeps it out, %s", async (_, regeneration) => {
    const db = await import("@rainbot/db");
    vi.mocked(db.getSessionWorldChanges).mockResolvedValue({
      status: "failed",
      report: null,
      pages: [],
      tooLate: true,
      hasNotes: true,
    });
    vi.mocked(db.getWorldUpdateAfterRegeneration).mockResolvedValue("later-sessions");
    session.current = sessionRow({ status: "done", regeneration });

    expect(await notes(PLAYER)).toEqual({ failed: TOO_LATE, admin: null });
    expect(await notes(ADMIN)).toEqual({ failed: TOO_LATE, admin: null });

    // Everyone is left out in Who's who by now: nothing is left to call safe.
    session.current = sessionRow({
      status: "done",
      regeneration,
      recap: null,
      transcriptHasLines: false,
    });
    expect((await notes(PLAYER)).failed).toMatch(/can't add it any more\.$/);
  });

  it("promises players nothing for a re-transcription, which may write no ledger", async () => {
    const db = await import("@rainbot/db");
    vi.mocked(db.getWorldUpdateAfterRegeneration).mockResolvedValue("available");
    session.current = sessionRow({
      status: "done",
      regeneration: { ...REGENERATION, kind: "retranscription", step: "transcribing" },
    });

    expect(await notes(PLAYER)).toEqual({ failed: PLAIN, admin: null });
    expect((await notes(ADMIN)).admin).toBe(
      "Libby will add this session to the world once the re-transcription finishes, if she hears any speech. If she hears none, the world update stays failed.",
    );
  });

  it("asks nothing when no regeneration runs", async () => {
    const db = await import("@rainbot/db");
    expect(await notes(PLAYER)).toEqual({ failed: PLAIN, admin: null });
    expect(await notes(ADMIN)).toEqual({ failed: PLAIN, admin: null });
    expect(db.getWorldUpdateAfterRegeneration).not.toHaveBeenCalled();
  });
});

// Reprocessing spends model time, so only site admins may ask for it.
const adminActions = [
  { name: "regenerate", requested: () => worker.requestInferenceRegeneration },
  { name: "regenerateTranscript", requested: () => worker.requestTranscriptRegeneration },
  { name: "retryFailedTranscriptions", requested: () => worker.requestFailedTranscriptionRetry },
] as const;

describe.each(adminActions)("action $name", ({ name, requested }) => {
  const action = page.actions[name] as (event: never) => unknown;

  it("runs for a site admin", async () => {
    const result = await call(action, ADMIN);
    expect(result).toMatchObject({ kind: "redirect", status: 303 });
    expect(vi.mocked<(id: string) => unknown>(requested()).mock.calls[0]![0]).toBe(SESSION);
  });

  it.each([DM, PLAYER, OUTSIDER])("refuses %s", async (user) => {
    expect(await call(action, user)).toMatchObject({ kind: "error", status: 403 });
    expect(requested()).not.toHaveBeenCalled();
  });

  it("needs a login", async () => {
    expect(await call(action, null)).toMatchObject({ kind: "error", status: 401 });
    expect(requested()).not.toHaveBeenCalled();
  });

  it("is a 404 through another campaign's URL, even for an admin", async () => {
    expect(await call(action, ADMIN, { campaign: OTHER_CAMPAIGN })).toMatchObject({
      kind: "error",
      status: 404,
    });
    expect(requested()).not.toHaveBeenCalled();
  });

  it.each(["recording", "closing", "transcribing", "summarizing"] as const)(
    "waits while the session is %s",
    async (status) => {
      session.current = sessionRow({ status });
      expect(await call(action, ADMIN)).toMatchObject({ kind: "fail", status: 409 });
      expect(requested()).not.toHaveBeenCalled();
    },
  );

  it("waits while a regeneration of the finished session runs", async () => {
    session.current = sessionRow({ status: "done", regeneration: REGENERATION });
    expect(await call(action, ADMIN)).toMatchObject({ kind: "fail", status: 409 });
    expect(requested()).not.toHaveBeenCalled();
  });
});

// Retrying a world update also spends model time, so it is the site admin's.
describe("action retryWorldUpdate", () => {
  const action = page.actions.retryWorldUpdate as (event: never) => unknown;

  it("queues the retry for a site admin", async () => {
    expect(await call(action, ADMIN)).toMatchObject({ kind: "redirect", status: 303 });
    expect(worker.requestWorldUpdateRetry).toHaveBeenCalledWith(SESSION);
  });

  it.each([DM, PLAYER, OUTSIDER])("refuses %s", async (user) => {
    expect(await call(action, user)).toMatchObject({ kind: "error", status: 403 });
    expect(worker.requestWorldUpdateRetry).not.toHaveBeenCalled();
  });

  it("needs a login", async () => {
    expect(await call(action, null)).toMatchObject({ kind: "error", status: 401 });
  });

  it("says a session whose notes are withheld waits for its new recap", async () => {
    vi.mocked(worker.requestWorldUpdateRetry).mockResolvedValueOnce({ kind: "notes-withheld" });
    expect(await call(action, ADMIN)).toMatchObject({
      kind: "fail",
      status: 409,
      data: { message: NOTES_WITHHELD },
    });
  });

  it("says to retry after a regeneration rather than that the session is unfinished", async () => {
    session.current = sessionRow({ status: "done", regeneration: REGENERATION });
    vi.mocked(worker.requestWorldUpdateRetry).mockResolvedValueOnce({
      kind: "session-unfinished",
    });
    expect(await call(action, ADMIN)).toMatchObject({
      kind: "fail",
      status: 409,
      data: {
        message:
          "Libby is regenerating this session. If the world update is still failed once that finishes, use Run again in the session menu.",
      },
    });
  });

  it("says Libby adds the session itself when the regeneration finishes", async () => {
    const db = await import("@rainbot/db");
    session.current = sessionRow({ status: "done", regeneration: REGENERATION });
    vi.mocked(worker.requestWorldUpdateRetry).mockResolvedValueOnce({
      kind: "session-unfinished",
    });
    vi.mocked(db.getWorldUpdateAfterRegeneration).mockResolvedValueOnce("available");
    expect(await call(action, ADMIN)).toMatchObject({
      kind: "fail",
      status: 409,
      data: {
        message: "Libby will add this session to the world once the regeneration finishes.",
      },
    });
  });

  it("says a regenerated session stays out once a later session is in the world", async () => {
    const db = await import("@rainbot/db");
    session.current = sessionRow({ status: "done", regeneration: REGENERATION });
    vi.mocked(worker.requestWorldUpdateRetry).mockResolvedValueOnce({
      kind: "session-unfinished",
    });
    vi.mocked(db.getWorldUpdateAfterRegeneration).mockResolvedValueOnce("later-sessions");
    expect(await call(action, ADMIN)).toMatchObject({
      kind: "fail",
      status: 409,
      data: {
        message:
          "A later session is already in the world, and Libby adds sessions in order, so she can't add this one any more.",
      },
    });
  });

  it("explains when later sessions already built on the world", async () => {
    vi.mocked(worker.requestWorldUpdateRetry).mockResolvedValueOnce({ kind: "later-sessions" });
    expect(await call(action, ADMIN)).toMatchObject({
      kind: "fail",
      status: 409,
      data: {
        message:
          "A later session has been added to the world since, and Libby adds sessions in order, so she can't add this one any more. Its recap and transcript are safe.",
      },
    });

    session.current = sessionRow({ status: "done", recap: null, transcriptHasLines: false });
    vi.mocked(worker.requestWorldUpdateRetry).mockResolvedValueOnce({ kind: "later-sessions" });
    expect(await call(action, ADMIN)).toMatchObject({
      data: { message: expect.stringMatching(/can't add this one any more\.$/) },
    });
  });

  it("is offered to site admins only", async () => {
    const offered = async (user: string) =>
      ((await call(page.load, user)) as { value: { canRetryWorldUpdate: boolean } }).value
        .canRetryWorldUpdate;
    expect(await offered(ADMIN)).toBe(true);
    expect(await offered(DM)).toBe(false);
  });
});
