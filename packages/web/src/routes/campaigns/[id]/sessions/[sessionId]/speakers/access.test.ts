import { render } from "svelte/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionDetail, SessionSpeakers } from "@rainbot/db";
import {
  ADMIN,
  CAMPAIGN,
  DM,
  OUTSIDER,
  PLAYER,
  REMOVED,
  resetAccess,
  resetAccessQueries,
} from "../../../../../../test/campaign-access.ts";
import { formRequest, outcome, routeEvent } from "../../../../../../test/route.ts";

// Who's who: anyone in the campaign can name the voices of a single-microphone
// upload. Campaign roles decide it, never Discord server permissions.

const SESSION = "room-1";

const state = vi.hoisted(() => ({
  session: null as SessionDetail | null,
  speakers: null as SessionSpeakers | null,
}));

vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../../../../test/campaign-access.ts");
  return {
    ...actual,
    ...accessQueries,
    getSessionDetail: vi.fn(async (id: string) =>
      state.session?.id === id ? state.session : null,
    ),
    wouldWaitForBilling: vi.fn(async () => false),
    getSessionSpeakers: vi.fn(async () => state.speakers),
    getCampaignVoices: vi.fn(async () => new Map([[PLAYER, [1, 0, 0]]])),
    saveSpeakerAssignments: vi.fn(async () => ({ status: "saved" })),
  };
});

const db = await import("@rainbot/db");
const page = await import("./+page.server.ts");
const { default: SpeakersPage } = await import("./+page.svelte");

const URL_BASE = `http://localhost/campaigns/${CAMPAIGN}/sessions/${SESSION}/speakers`;

function speaker(label: string, position: number, embedding: number[] | null) {
  return {
    label,
    position,
    talkSeconds: 600 / position,
    turns: [[0, 10]] as [number, number][],
    samples: [{ segmentId: `turn-0000${position}`, text: "We open the door." }],
    embedding,
    userId: null,
    guestName: null,
    ignored: false,
  };
}

function load(user: string | null) {
  return outcome(() =>
    page.load(
      routeEvent(page.load, {
        user,
        url: URL_BASE,
        params: { id: CAMPAIGN, sessionId: SESSION },
      }) as never,
    ),
  );
}

function act(
  action: "save" | "confirm",
  user: string | null,
  fields: Record<string, string> = {
    "choice:speaker:1": `member:${DM}`,
    "choice:speaker:2": "ignore",
  },
) {
  const handler = page.actions[action];
  return outcome(() =>
    handler(
      routeEvent(handler, {
        user,
        url: `${URL_BASE}?/${action}`,
        request: formRequest(fields, `${URL_BASE}?/${action}`),
        params: { id: CAMPAIGN, sessionId: SESSION },
      }) as never,
    ),
  );
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.clearAllMocks();
  state.session = {
    id: SESSION,
    campaignId: CAMPAIGN,
    status: "transcribing",
    transcriptArtifact: null,
  } as unknown as SessionDetail;
  state.speakers = {
    sessionId: SESSION,
    status: "transcribing",
    confirmedAt: null,
    speakers: [speaker("speaker:1", 1, [0, 1, 0]), speaker("speaker:2", 2, [1, 0, 0])],
  };
});

describe("Who's who page", () => {
  it.each([DM, PLAYER, ADMIN])("shows %s the voices", async (user) => {
    const result = await load(user);
    expect(result.kind).toBe("ok");
  });

  it("suggests a member whose remembered voice matches, without sending embeddings", async () => {
    const result = await load(PLAYER);
    const value = (result as { value: { speakers: Record<string, unknown>[] } }).value;
    expect(value.speakers[1]).toMatchObject({ suggestion: { userId: PLAYER, score: 100 } });
    expect(value.speakers[0]).toMatchObject({ suggestion: null });
    expect(value.speakers.every((s) => !("embedding" in s))).toBe(true);
  });

  it.each([
    [false, false, "The recap is written once you confirm.", "Confirm and write the recap"],
    [
      false,
      true,
      "Confirm the names now, and Libby will write the recap once a subscription is active for this campaign.",
      "Confirm names",
    ],
    [
      true,
      false,
      "Changing a name writes the transcript and recap again.",
      "Save and rewrite the recap",
    ],
    [
      true,
      true,
      "If you change a name, Libby will write the transcript and recap again once a subscription is active for this campaign.",
      "Save names",
    ],
    [
      true,
      true,
      "If you change a name, Libby will use it when she writes the recap, once a subscription is active for this campaign.",
      "Save names",
      "summarizing",
    ],
  ])(
    "confirmed %s, waiting for billing %s: says when",
    async (confirmed, waits, words, button, status = "done") => {
      state.speakers = {
        ...state.speakers!,
        status,
        confirmedAt: confirmed ? new Date() : null,
      };
      vi.mocked(db.wouldWaitForBilling).mockResolvedValueOnce(waits);
      const { value } = (await load(PLAYER)) as { value: object };
      const { body } = render(SpeakersPage, { props: { data: value as never, form: null } });
      expect(body.replace(/\s+/g, " ")).toContain(words);
      expect(body).toMatch(new RegExp(`>\\s*${button}\\s*</button`));
    },
  );

  it("lets a voice that is left out be played, so it can be brought back", async () => {
    const leftOut = { ...speaker("speaker:2", 2, null), ignored: true };
    leftOut.samples = [{ segmentId: "turn-00002", text: null }] as never;
    state.speakers = { ...state.speakers!, speakers: [leftOut] };
    const { value } = (await load(PLAYER)) as { value: object };
    const { body } = render(SpeakersPage, { props: { data: value as never, form: null } });
    expect(body).toContain('aria-label="Play sample 1 of Speaker 2"');
    expect(body).not.toContain('class="quote');
  });

  it("opens when billing can't be read", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    vi.mocked(db.wouldWaitForBilling).mockRejectedValueOnce(new Error("db down"));
    expect(await load(PLAYER)).toMatchObject({ kind: "ok", value: { waits: false } });
  });

  it.each([OUTSIDER, REMOVED])("refuses %s", async (user) => {
    expect(await load(user)).toMatchObject({ kind: "error", status: 403 });
  });

  it("sends a signed-out visitor to Libby's login page", async () => {
    expect(await load(null)).toMatchObject({
      kind: "redirect",
      location: `/auth/login?returnTo=${encodeURIComponent(`/campaigns/${CAMPAIGN}/sessions/${SESSION}/speakers`)}`,
    });
  });

  it("is a 404 for a session recorded a file per player", async () => {
    state.speakers = null;
    expect(await load(PLAYER)).toMatchObject({ kind: "error", status: 404 });
  });
});

describe("naming voices", () => {
  it("lets a player save names for later", async () => {
    expect(await act("save", PLAYER)).toMatchObject({ kind: "ok", value: { saved: true } });
    expect(db.saveSpeakerAssignments).toHaveBeenCalledWith(
      SESSION,
      [
        { label: "speaker:1", kind: "member", userId: DM },
        { label: "speaker:2", kind: "ignore" },
      ],
      false,
    );
  });

  it("keeps guests by name and treats a blank guest as unnamed", async () => {
    await act("save", PLAYER, {
      "choice:speaker:1": "guest",
      "guest:speaker:1": "  Aunt   Mae ",
      "choice:speaker:2": "guest",
    });
    expect(db.saveSpeakerAssignments).toHaveBeenCalledWith(
      SESSION,
      [
        { label: "speaker:1", kind: "guest", name: "Aunt Mae" },
        { label: "speaker:2", kind: "unset" },
      ],
      false,
    );
  });

  it("only files a voice under someone in this campaign", async () => {
    const result = await act("confirm", PLAYER, { "choice:speaker:1": `member:${OUTSIDER}` });
    expect(result).toMatchObject({ kind: "fail", status: 400 });
    expect(db.saveSpeakerAssignments).not.toHaveBeenCalled();
  });

  it("asks for every voice before confirming", async () => {
    vi.mocked(db.saveSpeakerAssignments).mockResolvedValueOnce({ status: "incomplete" });
    expect(await act("confirm", PLAYER)).toMatchObject({ kind: "fail", status: 400 });
  });

  it("lets the waiting run go on once confirmed", async () => {
    vi.mocked(db.saveSpeakerAssignments).mockResolvedValueOnce({
      status: "confirmed",
      runId: "run-1",
    });
    expect(await act("confirm", PLAYER)).toMatchObject({
      kind: "redirect",
      location: `/campaigns/${CAMPAIGN}/sessions/${SESSION}`,
    });
  });

  it("goes back to a finished session whether or not the names start a rewrite", async () => {
    state.session = { ...state.session!, status: "done", transcriptArtifact: {} as never };
    for (const runId of ["run-2", null]) {
      vi.mocked(db.saveSpeakerAssignments).mockResolvedValueOnce({ status: "confirmed", runId });
      expect((await act("confirm", PLAYER)).kind).toBe("redirect");
    }
  });

  it.each([OUTSIDER, REMOVED])("refuses %s", async (user) => {
    expect(await act("confirm", user)).toMatchObject({ kind: "error", status: 403 });
    expect(db.saveSpeakerAssignments).not.toHaveBeenCalled();
  });
});
