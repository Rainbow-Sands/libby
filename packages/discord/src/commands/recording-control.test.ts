import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Who may start and stop a recording, decided from Libby's own records: the
// campaign's setting, campaign roles and the site admin flag. Nothing here
// knows about Discord server permissions.
const db = vi.hoisted(() => ({ getCampaignMeta: vi.fn(), getCampaignRoleHolders: vi.fn() }));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));

const {
  canControlRecording,
  checkRecordingControl,
  checkStopControl,
  CONTROL_FIRST_READ_MS,
  CONTROL_READ_LIMIT_MS,
  CONTROL_REFRESH_MS,
  CONTROL_WAIT_MS,
  loadRecordingControl,
  rememberRecordingControl,
} = await import("./recording-control.ts");

const DM = "dm-1";
const PLAYER = "player-1";
const ADMIN = "admin-1";
const OUTSIDER = "outsider-1";

let control: "members" | "dm" = "members";
let members = [DM, PLAYER];

beforeEach(() => {
  vi.clearAllMocks();
  control = "members";
  members = [DM, PLAYER];
  db.getCampaignMeta.mockImplementation(async () => ({
    guildId: "guild-1",
    name: "The Sunken Library",
    dmId: DM,
    recordingControl: control,
  }));
  db.getCampaignRoleHolders.mockImplementation(async () => ({
    memberIds: [...members],
    adminIds: [ADMIN],
  }));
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
      expect(await checkRecordingControl(user, "campaign-1", action)).toMatchObject({
        allowed: true,
        record: { campaignName: "The Sunken Library" },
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

const refused = () => Promise.reject(new Error("connect ECONNREFUSED"));
const hanging = () => new Promise<never>(() => {});

describe("stopping while the database can't answer", () => {
  const goAway = (how: () => Promise<never>) => {
    db.getCampaignMeta.mockImplementation(how);
    db.getCampaignRoleHolders.mockImplementation(how);
  };
  const recordings: ReturnType<typeof rememberRecordingControl>[] = [];
  // What a live recording does about someone it couldn't check.
  const asked = { note: vi.fn(() => true), keep: vi.fn(), stop: vi.fn() };
  // A recording that began while the database answered.
  async function recording() {
    const remembered = rememberRecordingControl(
      "campaign-1",
      await loadRecordingControl("campaign-1"),
      asked,
    );
    recordings.push(remembered);
    return { campaignId: "campaign-1", control: remembered };
  }
  async function ask(user: string, session: Awaited<ReturnType<typeof recording>>) {
    const answer = checkStopControl(user, session);
    await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS);
    return answer;
  }

  beforeEach(() => {
    asked.note.mockReturnValue(true);
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    for (const remembered of recordings.splice(0)) remembered.stop();
    // The last read of a database that hangs.
    await vi.advanceTimersByTimeAsync(CONTROL_READ_LIMIT_MS);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  const CANT = "Libby can't check right now whether you're allowed to stop this recording.";
  const UNSURE = `${CANT} She'll remember that you asked, and stop once she can check that you are.`;
  const MEMBERS_REPLY = `${UNSURE} Anyone she already knows as the DM or a player of **The Sunken Library** can still stop it right away. Disconnecting Libby from the voice channel also ends the recording.`;
  const DM_REPLY = `${UNSURE} The DM of **The Sunken Library** can still stop it right away. Disconnecting Libby from the voice channel also ends the recording.`;

  describe.each([
    ["refuses connections", refused],
    ["hangs", hanging],
  ])("when it %s", (_how, how) => {
    it.each([
      ["members", DM, null],
      ["members", PLAYER, null],
      ["members", ADMIN, null],
      ["members", OUTSIDER, MEMBERS_REPLY],
      ["dm", DM, null],
      ["dm", ADMIN, null],
      ["dm", PLAYER, DM_REPLY],
      ["dm", OUTSIDER, DM_REPLY],
    ] as const)("with %s, answers %s by the same rule", async (setting, user, reply) => {
      control = setting;
      const session = await recording();
      goAway(how);
      expect(await ask(user, session)).toEqual(
        reply === null ? { allowed: true } : { allowed: false, reply },
      );
    });

    it("lets nobody stop, but names the way out, when the roles were never read", async () => {
      goAway(how);
      const unread = rememberRecordingControl("campaign-1", null, asked);
      recordings.push(unread);
      expect(await ask(DM, { campaignId: "campaign-1", control: unread })).toEqual({
        allowed: false,
        reply: `${UNSURE} Disconnecting her from the voice channel ends it right away.`,
      });
    });
  });

  it.each([
    [
      "members",
      `${CANT} Anyone she already knows as the DM or a player of **The Sunken Library** still can. Disconnecting Libby from the voice channel also ends the recording.`,
    ],
    [
      "dm",
      `${CANT} The DM of **The Sunken Library** still can. Disconnecting Libby from the voice channel also ends the recording.`,
    ],
    [null, `${CANT} Disconnecting her from the voice channel ends it.`],
  ] as const)(
    "doesn't promise to remember what the disk refused, with %s",
    async (setting, reply) => {
      asked.note.mockReturnValue(false);
      control = setting ?? "members";
      const session = await recording();
      goAway(refused);
      if (!setting) {
        session.control = rememberRecordingControl("campaign-1", null, asked);
        recordings.push(session.control);
      }
      expect(await ask(OUTSIDER, session)).toEqual({ allowed: false, reply });
    },
  );

  describe("someone it couldn't check", () => {
    const comeBack = () => {
      db.getCampaignMeta.mockImplementation(async () => ({
        name: "The Sunken Library",
        dmId: DM,
        recordingControl: control,
      }));
      db.getCampaignRoleHolders.mockImplementation(async () => ({
        memberIds: [...members],
        adminIds: [ADMIN],
      }));
    };

    it.each([
      ["refuses", refused],
      ["hangs", hanging],
    ])("stops it as soon as a database that %s answers, if they may", async (_how, how) => {
      const session = await recording();
      goAway(how);
      await ask("new-player", session);
      expect(asked.note).toHaveBeenCalledWith("new-player");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(asked.stop).not.toHaveBeenCalled();
      expect(asked.keep).not.toHaveBeenCalled();

      members = [DM, "new-player"];
      comeBack();
      await vi.advanceTimersByTimeAsync(CONTROL_FIRST_READ_MS + CONTROL_READ_LIMIT_MS);
      expect(asked.stop).toHaveBeenCalledOnce();
      expect(asked.keep).not.toHaveBeenCalled();
    });

    it("is forgotten if they may not, also when they get a role later", async () => {
      const session = await recording();
      goAway(refused);
      await ask(OUTSIDER, session);
      comeBack();
      await vi.advanceTimersByTimeAsync(CONTROL_FIRST_READ_MS);
      expect(asked.keep).toHaveBeenCalledExactlyOnceWith([]);
      members = [DM, OUTSIDER];
      await vi.advanceTimersByTimeAsync(3 * CONTROL_REFRESH_MS);
      expect(asked.stop).not.toHaveBeenCalled();
      expect(asked.keep).toHaveBeenCalledExactlyOnceWith([]);
    });

    it("counts though someone else who asked may not", async () => {
      const session = await recording();
      goAway(refused);
      await ask(OUTSIDER, session);
      await ask("new-player", session);
      members = [DM, "new-player"];
      comeBack();
      await vi.advanceTimersByTimeAsync(CONTROL_FIRST_READ_MS);
      expect(asked.stop).toHaveBeenCalledOnce();
    });

    it("isn't refused by a read that began before they asked, unlike whoever asked earlier", async () => {
      const session = await recording();
      const before = Promise.withResolvers<{ memberIds: string[]; adminIds: string[] }>();
      session.control.ask(OUTSIDER);
      db.getCampaignRoleHolders.mockImplementationOnce(() => before.promise);
      await vi.advanceTimersByTimeAsync(CONTROL_FIRST_READ_MS);
      session.control.ask("new-player");
      members = [DM, "new-player"];
      before.resolve({ memberIds: [DM], adminIds: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(asked.keep).toHaveBeenCalledExactlyOnceWith(["new-player"]);
      expect(asked.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(CONTROL_FIRST_READ_MS);
      expect(asked.stop).toHaveBeenCalledOnce();
    });

    it("is noted again while the outage lasts, in case the disk refused it", async () => {
      const session = await recording();
      goAway(refused);
      asked.note.mockReturnValue(false);
      await ask(OUTSIDER, session);
      asked.note.mockClear();
      await vi.advanceTimersByTimeAsync(2 * CONTROL_FIRST_READ_MS);
      expect(asked.note.mock.calls).toEqual([[OUTSIDER], [OUTSIDER]]);
    });

    it("doesn't stop a recording that ended meanwhile", async () => {
      const session = await recording();
      goAway(refused);
      await ask("new-player", session);
      members = [DM, "new-player"];
      comeBack();
      session.control.stop();
      await vi.advanceTimersByTimeAsync(CONTROL_REFRESH_MS);
      expect(asked.stop).not.toHaveBeenCalled();
    });
  });

  describe("the note on disk of someone who is being checked", () => {
    it("is there before anything is waited for, and stays while they may stop it", async () => {
      const session = await recording();
      const answer = checkStopControl(PLAYER, session);
      expect(asked.note).toHaveBeenCalledExactlyOnceWith(PLAYER);
      await expect(answer).resolves.toMatchObject({ allowed: true });
      expect(asked.keep).not.toHaveBeenCalled();
    });

    it("is taken back when they may not", async () => {
      const session = await recording();
      await expect(checkStopControl(OUTSIDER, session)).resolves.toMatchObject({ allowed: false });
      expect(asked.keep).toHaveBeenCalledExactlyOnceWith([]);
    });

    it("stays when somebody else is refused meanwhile", async () => {
      const session = await recording();
      const release = session.control.hold(PLAYER);
      await checkStopControl(OUTSIDER, session);
      expect(asked.keep).toHaveBeenCalledExactlyOnceWith([PLAYER]);
      // Someone who waits longer is refused by a later read.
      session.control.ask("another");
      await vi.advanceTimersByTimeAsync(CONTROL_FIRST_READ_MS);
      expect(asked.keep).toHaveBeenLastCalledWith([PLAYER]);
      release();
      expect(asked.keep).toHaveBeenLastCalledWith([]);
    });
  });

  // Right answers, but never within the time someone waits for one.
  describe.each([4_000, 6_000, 10_000])("when it takes %i ms to answer", (ms) => {
    const pause = () => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const slowDown = () => {
      const [meta, holders] = [db.getCampaignMeta, db.getCampaignRoleHolders].map(
        (query) => query.getMockImplementation()!,
      );
      db.getCampaignMeta.mockImplementation(() => pause().then(() => meta!()));
      db.getCampaignRoleHolders.mockImplementation(() => pause().then(() => holders!()));
    };
    const unread = () => {
      const remembered = rememberRecordingControl("campaign-1", null, asked);
      recordings.push(remembered);
      return { campaignId: "campaign-1", control: remembered };
    };

    it("lets whoever the last answer allows stop at once", async () => {
      const session = await recording();
      slowDown();
      expect(await ask(PLAYER, session)).toEqual({ allowed: true });
    });

    it("stops for a player it didn't know, as soon as the answer is there", async () => {
      const session = await recording();
      members = [DM, "new-player"];
      slowDown();
      expect(await ask("new-player", session)).toMatchObject({ allowed: false });
      await vi.advanceTimersByTimeAsync(ms - CONTROL_WAIT_MS - 1);
      expect(asked.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(asked.stop).toHaveBeenCalledOnce();
      expect(db.getCampaignMeta).toHaveBeenCalledTimes(2);
    });

    it("stops for a player when the roles were never read", async () => {
      slowDown();
      const session = unread();
      expect(await ask(PLAYER, session)).toMatchObject({ allowed: false });
      await vi.advanceTimersByTimeAsync(ms - CONTROL_WAIT_MS);
      expect(asked.stop).toHaveBeenCalledOnce();
    });

    it("records on for someone who may not", async () => {
      const session = await recording();
      slowDown();
      await ask(OUTSIDER, session);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(asked.stop).not.toHaveBeenCalled();
      expect(asked.keep).toHaveBeenCalledExactlyOnceWith([]);
    });

    it("keeps the roles it reads, and lets them stop at once from then on", async () => {
      slowDown();
      const session = unread();
      await vi.advanceTimersByTimeAsync(CONTROL_FIRST_READ_MS + ms);
      expect(await ask(PLAYER, session)).toEqual({ allowed: true });
    });

    it("still says who may start, and who may stop after a restart", async () => {
      slowDown();
      for (const [user, allowed] of [
        [PLAYER, true],
        [OUTSIDER, false],
      ] as const) {
        const check = checkRecordingControl(user, "campaign-1", "start");
        await vi.advanceTimersByTimeAsync(ms);
        expect(await check).toMatchObject({ allowed });
      }
    });

    it("doesn't refuse someone because of a read from before they got their role", async () => {
      const session = await recording();
      let read!: () => void;
      const waiting = new Promise<void>((resolve) => (read = resolve));
      const before = [...members];
      db.getCampaignRoleHolders.mockImplementationOnce(async () => {
        await waiting;
        return { memberIds: before, adminIds: [] };
      });
      await vi.advanceTimersByTimeAsync(CONTROL_REFRESH_MS);
      members = [DM, "new-player"];
      slowDown();
      const answer = checkStopControl("new-player", session);
      read();
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS);
      expect(await answer).toMatchObject({ allowed: false });
      expect(asked.keep).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(ms);
      expect(asked.stop).toHaveBeenCalledOnce();
    });
  });

  it("asks a database that hangs one thing at a time, however many want to stop", async () => {
    const session = await recording();
    let open = 0;
    let most = 0;
    db.getCampaignMeta.mockClear();
    db.getCampaignMeta.mockImplementation(() => {
      most = Math.max(most, ++open);
      return new Promise((_, reject) =>
        setTimeout(() => {
          open--;
          reject(new Error("canceled"));
        }, 35_000),
      );
    });
    for (const user of [OUTSIDER, "new-player", "someone"]) await ask(user, session);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(most).toBe(1);
    // 35 seconds each, 5 apart.
    expect(db.getCampaignMeta.mock.calls.length).toBeLessThanOrEqual(92);
  });

  it("goes by roles and a setting that changed before the outage", async () => {
    const session = await recording();
    members = [DM, "new-player"];
    await vi.advanceTimersByTimeAsync(CONTROL_REFRESH_MS);
    goAway(refused);
    expect(await ask("new-player", session)).toEqual({ allowed: true });
    expect(await ask(PLAYER, session)).toMatchObject({ allowed: false });

    control = "dm";
    db.getCampaignMeta.mockResolvedValue({
      name: "The Sunken Library",
      dmId: DM,
      recordingControl: "dm",
    });
    db.getCampaignRoleHolders.mockResolvedValue({ memberIds: members, adminIds: [] });
    await vi.advanceTimersByTimeAsync(CONTROL_REFRESH_MS);
    goAway(refused);
    expect(await ask("new-player", session)).toEqual({ allowed: false, reply: DM_REPLY });
  });

  it("keeps the last answer through a long outage", async () => {
    const session = await recording();
    goAway(hanging);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await ask(PLAYER, session)).toEqual({ allowed: true });
  });

  it("asks the database first, so a role taken away a moment ago counts", async () => {
    const session = await recording();
    members = [DM];
    expect(await ask(PLAYER, session)).toEqual({
      allowed: false,
      reply: "Libby only lets the DM and players of **The Sunken Library** stop recording.",
    });
  });

  it("asks again soon for roles it could not read when the recording began", async () => {
    const remembered = rememberRecordingControl("campaign-1", null, asked);
    recordings.push(remembered);
    await vi.advanceTimersByTimeAsync(CONTROL_FIRST_READ_MS);
    goAway(refused);
    const session = { campaignId: "campaign-1", control: remembered };
    expect(await ask(PLAYER, session)).toEqual({ allowed: true });
  });

  it("stops asking once the recording has ended", async () => {
    const { control: remembered } = await recording();
    remembered.stop();
    db.getCampaignRoleHolders.mockClear();
    await vi.advanceTimersByTimeAsync(10 * CONTROL_REFRESH_MS);
    expect(db.getCampaignRoleHolders).not.toHaveBeenCalled();
  });
});
