import { beforeEach, describe, expect, it, vi } from "vitest";

// Who may start and stop a recording, decided from Libby's own records: the
// campaign's setting, campaign roles and the site admin flag. Nothing here
// knows about Discord server permissions.
const db = vi.hoisted(() => ({ getCampaignMeta: vi.fn(), getCampaignAccess: vi.fn() }));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));

const { canControlRecording, checkRecordingControl } = await import("./recording-control.ts");

const DM = "dm-1";
const PLAYER = "player-1";
const ADMIN = "admin-1";
const OUTSIDER = "outsider-1";
const MEMBERS = new Set([DM, PLAYER]);

let control: "members" | "dm" = "members";

beforeEach(() => {
  vi.clearAllMocks();
  control = "members";
  db.getCampaignMeta.mockImplementation(async () => ({
    guildId: "guild-1",
    name: "The Sunken Library",
    dmId: DM,
    recordingControl: control,
  }));
  db.getCampaignAccess.mockImplementation(async (_campaignId: string, userId: string) => {
    const isAdmin = userId === ADMIN;
    const isMember = MEMBERS.has(userId);
    return { isAdmin, isMember, canAccess: isAdmin || isMember };
  });
});

describe("canControlRecording", () => {
  it.each([
    // control, who, allowed
    ["members", "DM", true],
    ["members", "player", true],
    ["members", "site admin", true],
    ["members", "non-member", false],
    ["dm", "DM", true],
    ["dm", "player", false],
    ["dm", "site admin", true],
    ["dm", "non-member", false],
  ] as const)("with %s, the %s may control: %s", (setting, who, allowed) => {
    const facts = {
      DM: { userId: DM, isMember: true, isAdmin: false },
      player: { userId: PLAYER, isMember: true, isAdmin: false },
      "site admin": { userId: ADMIN, isMember: false, isAdmin: true },
      "non-member": { userId: OUTSIDER, isMember: false, isAdmin: false },
    }[who];
    expect(canControlRecording({ control: setting, dmId: DM, ...facts })).toBe(allowed);
  });
});

describe("checkRecordingControl", () => {
  it.each([
    ["members", DM],
    ["members", PLAYER],
    ["members", ADMIN],
    ["dm", DM],
    ["dm", ADMIN],
  ] as const)("with %s, lets %s start and stop", async (setting, user) => {
    control = setting;
    for (const action of ["start", "stop"] as const) {
      expect(await checkRecordingControl(user, "campaign-1", action)).toEqual({
        allowed: true,
        campaignName: "The Sunken Library",
      });
    }
  });

  it("with members, refuses someone outside the campaign", async () => {
    expect(await checkRecordingControl(OUTSIDER, "campaign-1", "stop")).toEqual({
      allowed: false,
      reply: "Libby only lets the DM and players of **The Sunken Library** stop recording.",
    });
  });

  it.each([PLAYER, OUTSIDER])("with dm, refuses %s", async (user) => {
    control = "dm";
    expect(await checkRecordingControl(user, "campaign-1", "start")).toEqual({
      allowed: false,
      reply: "Libby only lets the DM of **The Sunken Library** start recording.",
    });
  });

  it("never mentions who else can override it", async () => {
    control = "dm";
    const result = await checkRecordingControl(PLAYER, "campaign-1", "stop");
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reply).not.toMatch(/admin|permission|server|team/i);
  });
});
