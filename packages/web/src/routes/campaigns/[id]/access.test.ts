import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { SessionStatus } from "@rainbot/db";
import {
  ADMIN,
  CAMPAIGN,
  DM,
  MISSING_CAMPAIGN,
  OUTSIDER,
  PLAYER,
  REMOVED,
  removeMember,
  resetAccess,
  resetAccessQueries,
} from "../../../test/campaign-access.ts";
import { formRequest, outcome, routeEvent, type Outcome } from "../../../test/route.ts";

// Who may reach each campaign page, endpoint and action. Access comes only
// from Libby's campaign roles and the site admin flag (see campaign-access.ts
// in src/test); writes are checked not to happen when access is refused.

vi.mock("$lib/server/env", () => ({ DISCORD_APPLICATION_ID: "app-123", BILLING_CONFIG: null }));

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../test/campaign-access.ts");
  const page = { id: "page-1", slug: "wren", kind: "character" };
  return {
    // Pure helpers the loads use (nameKey, WEEKDAYS, parseTimeOfDay, ...).
    ...actual,
    ...accessQueries,
    getWorldProgress: vi.fn(async () => ({
      writing: null,
      failed: [],
      unfinishedSessionId: null,
      unfinishedWaitsForBilling: false,
      billingHold: null,
    })),
    getWorldSummary: vi.fn(async () => []),
    listSilentRecordings: vi.fn(async () => new Map()),
    getLatestRunErrors: vi.fn(async () => new Map()),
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
    listWorldSessions: vi.fn(async () => []),
    lastMentioned: vi.fn(async () => new Map()),
    getWorldPage: vi.fn(async () => ({ ...page, memberUserId: null })),
    findWorldRedirect: vi.fn(async () => null),
    getUndoableWorldEditId: vi.fn(async () => "edit-1"),
    getWorldPageRef: vi.fn(async () => page),
    setWorldPageAvatar: vi.fn(async () => "avatar-1"),
    clearWorldPageAvatar: vi.fn(async () => {}),
    getWorldAvatar: vi.fn(async () => ({
      bucket: "artifacts",
      objectKey: "avatars/a.png",
      contentType: "image/png",
    })),
    ensureCampaignInviteCode: vi.fn(async () => "invite-code"),
    setCharacterName: vi.fn(async () => true),
    removeCampaignMember: vi.fn(async () => true),
    resetCampaignInviteCode: vi.fn(async () => "new-code"),
    getCampaignSettings: vi.fn(async (id: string) => ({
      id,
      name: "The Sunken Library",
      description: null,
      guildName: "Guild",
      recordingControl: "members",
    })),
    getCampaignReminder: vi.fn(async () => null),
    listAiAssignmentsForCampaign: vi.fn(async () => []),
    updateCampaignDetails: vi.fn(async () => {}),
    setCampaignRecordingControl: vi.fn(async () => {}),
    getRecapRotation: vi.fn(async () => []),
    skipCampaignRecapper: vi.fn(async () => ({ status: "skipped" })),
    setCampaignReminderSchedule: vi.fn(async () => true),
    setRecapRotation: vi.fn(async () => {}),
  };
});

vi.mock("@rainbot/storage", () => {
  const storage = {
    bucket: "artifacts",
    uploadBytes: vi.fn(async () => {}),
    downloadBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
  };
  return {
    getArtifactStorage: () => storage,
    avatarObjectKey: () => "avatars/key.png",
    bytesContentHash: () => "hash",
  };
});

const db = await import("@rainbot/db");
const storage = (await import("@rainbot/storage")).getArtifactStorage();
const home = await import("./+page.server.ts");
const world = await import("./world/+page.server.ts");
const worldPage = await import("./world/[slug]/+page.server.ts");
const members = await import("./members/+page.server.ts");
const settings = await import("./settings/+page.server.ts");
const schedule = await import("./schedule/+page.server.ts");
const avatar = await import("./world/[slug]/avatar/+server.ts");
const avatars = await import("./avatars/[avatarId]/+server.ts");

const AVATAR_ID = "33333333-3333-4333-8333-333333333333";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const BASE = `http://localhost/campaigns/${CAMPAIGN}`;

type Handler = (event: never) => unknown;

function call(
  handler: Handler,
  user: string | null,
  options: {
    url?: string;
    request?: () => Request;
    params?: Record<string, string>;
    headers?: Record<string, string>;
  } = {},
): Promise<Outcome> {
  return outcome(() =>
    handler(
      routeEvent(handler, {
        user,
        url: options.url ?? BASE,
        params: { id: CAMPAIGN, slug: "wren", avatarId: AVATAR_ID, ...options.params },
        request: options.request?.(),
        headers: options.headers,
      }) as never,
    ),
  );
}

function pngUpload(origin = "http://localhost"): Request {
  return new Request(`${BASE}/world/wren/avatar`, {
    method: "POST",
    headers: { "content-type": "image/png", origin },
    body: PNG,
  });
}

interface Gate {
  name: string;
  run: (user: string | null) => Promise<Outcome>;
  // What a signed-out visitor gets: pages send them to log in, endpoints 401.
  signedOut: "login" | 401;
  // Writes that must not happen when access is refused.
  writes?: () => Mock[];
}

const DB_WRITES = {
  invite: () => [vi.mocked(db.ensureCampaignInviteCode)],
};

// Pages and endpoints every member (and a site admin) may use.
const memberGates: Gate[] = [
  { name: "campaign home", run: (u) => call(home.load, u), signedOut: "login" },
  { name: "world index", run: (u) => call(world.load, u), signedOut: "login" },
  { name: "world page", run: (u) => call(worldPage.load, u), signedOut: "login" },
  { name: "avatar image", run: (u) => call(avatars.GET, u), signedOut: 401 },
  {
    name: "avatar upload",
    run: (u) => call(avatar.POST, u, { request: () => pngUpload() }),
    signedOut: 401,
    writes: () => [vi.mocked(db.setWorldPageAvatar), vi.mocked(storage.uploadBytes)],
  },
  {
    name: "avatar removal",
    run: (u) => call(avatar.DELETE, u, { request: () => new Request(BASE, { method: "DELETE" }) }),
    signedOut: 401,
    writes: () => [vi.mocked(db.clearWorldPageAvatar)],
  },
];

const scheduleForm = () =>
  formRequest({ day: "3", time: "19:30", timeZone: "America/St_Johns", recap: [PLAYER] });

// Pages and actions only the campaign's DM (or a site admin) may use.
const managerGates: Gate[] = [
  {
    name: "members page",
    run: (u) => call(members.load, u),
    signedOut: "login",
    writes: DB_WRITES.invite,
  },
  {
    name: "members: set a character name",
    run: (u) =>
      call(members.actions.character, u, {
        request: () => formRequest({ userId: PLAYER, characterName: "Bramble" }),
      }),
    signedOut: 401,
    writes: () => [vi.mocked(db.setCharacterName)],
  },
  {
    name: "members: remove a player",
    run: (u) => call(members.actions.remove, u, { request: () => formRequest({ userId: PLAYER }) }),
    signedOut: 401,
    writes: () => [vi.mocked(db.removeCampaignMember)],
  },
  {
    name: "members: reset the invite link",
    run: (u) => call(members.actions.resetInvite, u),
    signedOut: 401,
    writes: () => [vi.mocked(db.resetCampaignInviteCode)],
  },
  { name: "settings page", run: (u) => call(settings.load, u), signedOut: "login" },
  {
    name: "settings: save",
    run: (u) =>
      call(settings.actions.details, u, {
        request: () => formRequest({ name: "Renamed", description: "" }),
      }),
    signedOut: 401,
    writes: () => [vi.mocked(db.updateCampaignDetails)],
  },
  {
    name: "settings: who can record",
    run: (u) =>
      call(settings.actions.recording, u, {
        request: () => formRequest({ recordingControl: "dm" }),
      }),
    signedOut: 401,
    writes: () => [vi.mocked(db.setCampaignRecordingControl)],
  },
  { name: "schedule page", run: (u) => call(schedule.load, u), signedOut: "login" },
  {
    name: "schedule: save",
    run: (u) => call(schedule.actions.save, u, { request: scheduleForm }),
    signedOut: 401,
    writes: () => [vi.mocked(db.setCampaignReminderSchedule), vi.mocked(db.setRecapRotation)],
  },
  {
    name: "schedule: skip the recapper",
    run: (u) =>
      call(schedule.actions.skip, u, {
        request: () => formRequest({ recapper: PLAYER, sessionAt: "2026-12-18T22:30:00.000Z" }),
      }),
    signedOut: 401,
    writes: () => [vi.mocked(db.skipCampaignRecapper)],
  },
];

function expectRefused(result: Outcome, status: number) {
  expect(result).toMatchObject({ kind: "error", status });
}

function expectAllowed(result: Outcome) {
  expect(result.kind === "ok" || result.kind === "redirect").toBe(true);
  if (result.kind === "redirect") expect(result.location).not.toMatch(/^\/auth\//);
}

function expectSignedOut(gate: Gate, result: Outcome) {
  if (gate.signedOut === "login") {
    expect(result).toMatchObject({ kind: "redirect", status: 303 });
    expect((result as { location: string }).location).toMatch(/^\/auth\/login\?returnTo=/);
  } else {
    expectRefused(result, 401);
  }
}

function expectNoWrites(gate: Gate) {
  for (const write of gate.writes?.() ?? []) expect(write).not.toHaveBeenCalled();
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.clearAllMocks();
});

describe.each(memberGates)("$name (any member)", (gate) => {
  it.each([DM, PLAYER, ADMIN])("lets %s in", async (user) => {
    expectAllowed(await gate.run(user));
  });

  it.each([OUTSIDER, REMOVED])("refuses %s", async (user) => {
    expectRefused(await gate.run(user), 403);
    expectNoWrites(gate);
  });

  it("refuses a player removed from the campaign", async () => {
    expectAllowed(await gate.run(PLAYER));
    vi.clearAllMocks();
    removeMember(CAMPAIGN, PLAYER);
    expectRefused(await gate.run(PLAYER), 403);
    expectNoWrites(gate);
  });

  it("asks a signed-out visitor to log in", async () => {
    expectSignedOut(gate, await gate.run(null));
    expectNoWrites(gate);
  });
});

describe.each(managerGates)("$name (DM only)", (gate) => {
  it.each([DM, ADMIN])("lets %s in", async (user) => {
    expectAllowed(await gate.run(user));
  });

  // A player is refused whatever they can do in the Discord server: Libby
  // decides from campaign roles alone.
  it.each([PLAYER, OUTSIDER, REMOVED])("refuses %s", async (user) => {
    const result = await gate.run(user);
    expectRefused(result, 403);
    expect((result as { message: string }).message).toBe(
      "Libby only lets the campaign's DM manage it.",
    );
    expectNoWrites(gate);
  });

  it("refuses a DM once they are no longer in the campaign", async () => {
    removeMember(CAMPAIGN, DM);
    expectRefused(await gate.run(DM), 403);
    expectNoWrites(gate);
  });

  it("asks a signed-out visitor to log in", async () => {
    expectSignedOut(gate, await gate.run(null));
    expectNoWrites(gate);
  });
});

describe("campaign home", () => {
  async function homeFor(user: string) {
    const result = await call(home.load, user);
    return (result as { value: { canManage: boolean; canIngest: boolean } }).value;
  }

  it("offers management to the DM and site admins only", async () => {
    expect((await homeFor(DM)).canManage).toBe(true);
    expect((await homeFor(ADMIN)).canManage).toBe(true);
    expect((await homeFor(PLAYER)).canManage).toBe(false);
  });

  it("offers ingestion to members, not to a site admin outside the campaign", async () => {
    expect((await homeFor(PLAYER)).canIngest).toBe(true);
    expect((await homeFor(ADMIN)).canIngest).toBe(false);
  });

  it.each([DM, PLAYER, ADMIN])(
    "names the files without speech under a session for %s",
    async (user) => {
      const silent = {
        total: 2,
        players: [{ username: "Morgan", silent: 1, of: 1 }],
        nobody: false,
        tookTrialSlot: true,
      };
      vi.spyOn(db, "listSilentRecordings").mockResolvedValueOnce(new Map([["s1", silent]]));
      expect(await homeFor(user)).toMatchObject({
        silentRecordings: { s1: "Libby couldn't hear anyone in \u2068Morgan\u2069's recording." },
      });
    },
  );

  it.each([DM, PLAYER])("opens for %s when billing can't be read", async (user) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "getCampaignDmState").mockRejectedValueOnce(new Error("db down"));
    const data = await homeFor(user);
    expect(data).toMatchObject({ canIngest: true, standing: null });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("is a 404 for a campaign that doesn't exist, even to an admin", async () => {
    expectRefused(await call(home.load, ADMIN, { params: { id: MISSING_CAMPAIGN } }), 404);
  });
});

describe("campaign home: Get started", () => {
  async function withSessions(statuses: SessionStatus[], linked = true) {
    const detail = await db.getCampaignDetail(CAMPAIGN);
    vi.mocked(db.getCampaignDetail).mockResolvedValueOnce({
      ...detail!,
      linked,
      sessions: statuses.map((status, index) => ({
        id: `session-${index}`,
        title: null,
        status,
        startedAt: new Date("2026-12-18T20:00:00Z"),
        endedAt: null,
        waitingFor: null,
        stalled: false,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      })),
    });
    const result = await call(home.load, DM);
    return (result as { value: { recorded: boolean; botInviteUrl: string | null } }).value;
  }

  it("leaves 'Record a session' open while the only session failed", async () => {
    const page = await withSessions(["failed"]);
    expect(page.recorded).toBe(false);
    // Linked but not yet recorded, so the DM still sees the steps.
    expect(page.botInviteUrl).not.toBeNull();
  });

  it("ticks it for a session that finished or is still underway", async () => {
    expect((await withSessions(["failed", "done"])).recorded).toBe(true);
    expect((await withSessions(["transcribing"])).recorded).toBe(true);
  });

  it("hides the steps once the campaign is linked and recorded", async () => {
    expect((await withSessions(["done"])).botInviteUrl).toBeNull();
    expect((await withSessions(["done"], false)).botInviteUrl).not.toBeNull();
  });
});

describe("manager actions", () => {
  it("skips the recapper the page showed", async () => {
    const sessionAt = "2026-12-18T22:30:00.000Z";
    await call(schedule.actions.skip, DM, {
      request: () => formRequest({ recapper: PLAYER, sessionAt }),
    });
    const shown = { recapUserId: PLAYER, recapSessionAt: new Date(sessionAt) };
    expect(db.skipCampaignRecapper).toHaveBeenCalledWith(CAMPAIGN, expect.any(Date), shown);
  });

  it("skips nobody from a page that was out of date", async () => {
    const refusal = {
      kind: "fail",
      status: 409,
      data: {
        message:
          "This page was out of date, so Libby didn't skip anyone. It now shows who is on recap duty.",
      },
    };
    vi.mocked(db.skipCampaignRecapper).mockResolvedValueOnce({ status: "changed" });
    const shown = { recapper: PLAYER, sessionAt: "2026-12-11T22:30:00.000Z" };
    expect(
      await call(schedule.actions.skip, DM, { request: () => formRequest(shown) }),
    ).toMatchObject(refusal);
    // One from before the page said whom it shows.
    vi.mocked(db.skipCampaignRecapper).mockClear();
    expect(await call(schedule.actions.skip, DM, { request: () => formRequest({}) })).toMatchObject(
      refusal,
    );
    expect(db.skipCampaignRecapper).not.toHaveBeenCalled();
  });

  it("saves the DM's changes", async () => {
    await call(settings.actions.details, DM, {
      request: () => formRequest({ name: "  The   Drowned Stacks ", description: "" }),
    });
    expect(db.updateCampaignDetails).toHaveBeenCalledWith(CAMPAIGN, {
      name: "The Drowned Stacks",
      description: null,
    });
  });

  it.each([
    [DM, "dm"],
    [ADMIN, "members"],
  ] as const)("lets %s choose who can record (%s)", async (user, value) => {
    const result = await call(settings.actions.recording, user, {
      request: () => formRequest({ recordingControl: value }),
    });
    expect(result).toMatchObject({ kind: "ok", value: { recordingSaved: true } });
    expect(db.setCampaignRecordingControl).toHaveBeenCalledWith(CAMPAIGN, value);
  });

  it("refuses a recording setting it doesn't know", async () => {
    const result = await call(settings.actions.recording, DM, {
      request: () => formRequest({ recordingControl: "everyone" }),
    });
    expect(result).toMatchObject({ kind: "fail", status: 400 });
    expect(db.setCampaignRecordingControl).not.toHaveBeenCalled();
  });

  it("shows the DM the current recording setting", async () => {
    const result = await call(settings.load, DM);
    expect(result).toMatchObject({
      kind: "ok",
      value: { campaign: { recordingControl: "members" } },
    });
  });

  it("keeps the recap rotation to campaign members", async () => {
    vi.mocked(db.getRecapRotation).mockResolvedValue([
      { userId: PLAYER, username: PLAYER, characterName: null, lastRecappedAt: null },
    ] as never);
    await call(schedule.actions.save, DM, {
      request: () =>
        formRequest({ day: "3", time: "19:30", timeZone: "UTC", recap: [PLAYER, OUTSIDER] }),
    });
    expect(db.setRecapRotation).toHaveBeenCalledWith(CAMPAIGN, [PLAYER]);
  });

  it("is a 404 for a campaign that doesn't exist", async () => {
    expectRefused(
      await call(members.actions.resetInvite, ADMIN, { params: { id: MISSING_CAMPAIGN } }),
      404,
    );
    expect(db.resetCampaignInviteCode).not.toHaveBeenCalled();
  });
});

describe("avatar upload", () => {
  it("refuses an upload posted from another site", async () => {
    const result = await call(avatar.POST, PLAYER, {
      request: () => pngUpload("https://evil.example"),
    });
    expectRefused(result, 403);
    expect(db.setWorldPageAvatar).not.toHaveBeenCalled();
  });

  it("refuses a file that isn't the picture it claims to be", async () => {
    const result = await call(avatar.POST, PLAYER, {
      request: () =>
        new Request(BASE, {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: "<svg onload=alert(1)>",
        }),
    });
    expectRefused(result, 415);
    expect(storage.uploadBytes).not.toHaveBeenCalled();
  });

  it("stores a member's picture", async () => {
    const result = await call(avatar.POST, PLAYER, { request: () => pngUpload() });
    expect(result.kind).toBe("ok");
    expect(db.setWorldPageAvatar).toHaveBeenCalledWith(
      "page-1",
      expect.objectContaining({ contentType: "image/png", byteSize: PNG.byteLength }),
      PLAYER,
    );
  });
});

describe("avatar image", () => {
  it("serves an avatar privately with its stored type", async () => {
    const result = await call(avatars.GET, PLAYER);
    const response = (result as { value: Response }).value;
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toMatch(/^private/);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("is a 404 for an id that isn't a uuid, before any lookup", async () => {
    expectRefused(await call(avatars.GET, PLAYER, { params: { avatarId: "../secret" } }), 404);
    expect(db.getWorldAvatar).not.toHaveBeenCalled();
  });
});

describe("world page history undo", () => {
  it.each([DM, PLAYER, ADMIN])("offers %s the campaign's undoable edit", async (user) => {
    const result = await call(worldPage.load, user);
    expect(result.kind).toBe("ok");
    expect((result as { value: { undoableEditId: string | null } }).value.undoableEditId).toBe(
      "edit-1",
    );
    expect(db.getUndoableWorldEditId).toHaveBeenCalledWith(CAMPAIGN);
  });

  it("offers none when no edit can be undone", async () => {
    vi.mocked(db.getUndoableWorldEditId).mockResolvedValueOnce(null);
    const result = await call(worldPage.load, PLAYER);
    expect(
      (result as { value: { undoableEditId: string | null } }).value.undoableEditId,
    ).toBeNull();
  });
});

// A page renamed or merged away keeps its old address working: the page and
// its avatar endpoint send it on to the page's current slug, for members only.
describe("an old page address", () => {
  // marla-ven names no page now, and leads to marla-venn.
  function renamed(lookup: "page" | "ref") {
    if (lookup === "page") vi.mocked(db.getWorldPage).mockResolvedValueOnce(null);
    else vi.mocked(db.getWorldPageRef).mockResolvedValueOnce(null);
    vi.mocked(db.findWorldRedirect).mockResolvedValueOnce("marla-venn");
  }

  it("redirects the page permanently to its current slug, uncached, keeping the query", async () => {
    renamed("page");
    const headers: Record<string, string> = {};
    const result = await call(worldPage.load, PLAYER, {
      url: `${BASE}/world/marla-ven?asOf=s1`,
      params: { slug: "marla-ven" },
      headers,
    });
    expect(result).toEqual({
      kind: "redirect",
      status: 308,
      location: `/campaigns/${CAMPAIGN}/world/marla-venn?asOf=s1`,
    });
    expect(headers["cache-control"]).toBe("no-store");
  });

  it("redirects the avatar endpoint to the same endpoint under the current slug", async () => {
    renamed("ref");
    const headers: Record<string, string> = {};
    const result = await call(avatar.GET, PLAYER, {
      url: `${BASE}/world/marla-ven/avatar`,
      params: { slug: "marla-ven" },
      headers,
    });
    expect(result).toEqual({
      kind: "redirect",
      status: 308,
      location: `/campaigns/${CAMPAIGN}/world/marla-venn/avatar`,
    });
    expect(headers["cache-control"]).toBe("no-store");
  });

  it("sends an upload to the old address on to the page, keeping its method", async () => {
    renamed("ref");
    const result = await call(avatar.POST, PLAYER, {
      params: { slug: "marla-ven" },
      request: () => pngUpload(),
    });
    expect(result).toMatchObject({ kind: "redirect", status: 308 });
    expect(db.setWorldPageAvatar).not.toHaveBeenCalled();
  });

  it("tells an outsider nothing about where the page went", async () => {
    vi.mocked(db.getWorldPageRef).mockResolvedValueOnce(null);
    expectRefused(await call(avatar.GET, OUTSIDER, { params: { slug: "marla-ven" } }), 403);
    expect(db.findWorldRedirect).not.toHaveBeenCalled();
  });
});

describe("a page's avatar endpoint", () => {
  it("leads to the picture the page shows", async () => {
    vi.mocked(db.getWorldPageRef).mockResolvedValueOnce({ id: "page-1", avatarId: AVATAR_ID });
    expect(await call(avatar.GET, PLAYER)).toEqual({
      kind: "redirect",
      status: 302,
      location: `/campaigns/${CAMPAIGN}/avatars/${AVATAR_ID}`,
    });
  });

  it("is a 404 for a page without one", async () => {
    vi.mocked(db.getWorldPageRef).mockResolvedValueOnce({ id: "page-1", avatarId: null });
    expectRefused(await call(avatar.GET, PLAYER), 404);
  });
});
