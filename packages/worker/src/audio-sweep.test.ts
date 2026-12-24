import type { AudioReminder } from "@rainbot/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  listAudioReminders: vi.fn(),
  listExpiredWaits: vi.fn(),
  endExpiredWait: vi.fn(),
  markAudioReminded: vi.fn(),
}));
const findMissing = vi.hoisted(() => vi.fn());
vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/storage", () => ({
  audioObjectPrefix: (id: string) => `sessions/${id}/`,
  getAudioStorage: () => ({ bucket: "clips", findMissing }),
}));
vi.mock("./env.ts", () => ({ DISCORD_TOKEN: "token", WEB_URL: "https://libby.example" }));

const reminder = (...numbers: number[]): AudioReminder => ({
  campaignId: "c1",
  channelId: "text-1",
  timeZone: "America/New_York",
  sessions: numbers.map((number) => ({
    id: `session-${number}`,
    title: null,
    number,
    // Still the evening of the 18th in New York.
    startedAt: new Date("2026-12-19T01:00:00Z"),
    until: "2027-01-14",
  })),
});

// A Discord that keeps what is posted.
let channel: { author: { bot: boolean }; content: string }[];
let post: (content: string) => Response | Promise<Response>;
const posts = () => channel.map(({ content }) => content);

let sweepAudioWaits: () => Promise<void>;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ now: new Date("2027-01-08T12:00:00Z"), toFake: ["Date"] });
  vi.spyOn(console, "error").mockReturnValue();
  vi.spyOn(console, "warn").mockReturnValue();
  channel = [];
  post = (content) => {
    channel.push({ author: { bot: true }, content });
    return new Response("{}");
  };
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.method !== "POST") return Response.json(channel);
    const body = JSON.parse(init.body as string) as { content: string; allowed_mentions: unknown };
    expect(body.allowed_mentions).toEqual({ parse: [] });
    return post(body.content);
  });
  for (const mock of Object.values(db)) mock.mockReset();
  findMissing.mockReset();
  db.listAudioReminders.mockResolvedValue([]);
  db.listExpiredWaits.mockResolvedValue([]);
  ({ sweepAudioWaits } = await import("./audio-sweep.ts"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the reminder in the channel /start was used in", () => {
  it("names one session, its last safe day and its page", async () => {
    db.listAudioReminders.mockResolvedValue([reminder(4)]);
    await sweepAudioWaits();
    expect(posts()).toEqual([
      "Libby hasn't written up Session 4 · Dec 18 yet, because this campaign has no active subscription. She has all of its audio until January 14. After that some may be gone, and she can't write up what's missing. https://libby.example/campaigns/c1/sessions/session-4",
    ]);
    expect(db.markAudioReminded).toHaveBeenLastCalledWith(["session-4"]);
  });

  it("lists several in one message", async () => {
    db.listAudioReminders.mockResolvedValue([reminder(4, 5)]);
    await sweepAudioWaits();
    expect(posts()).toEqual([
      `Libby hasn't written up these sessions yet, because this campaign has no active subscription. After the date shown some of their audio may be gone, and she can't write up what's missing.
Session 4 · Dec 18: until January 14 <https://libby.example/campaigns/c1/sessions/session-4>
Session 5 · Dec 18: until January 14 <https://libby.example/campaigns/c1/sessions/session-5>`,
    ]);
    expect(db.markAudioReminded).toHaveBeenLastCalledWith(["session-4", "session-5"]);
  });

  it("fits any number in messages Discord takes", async () => {
    db.listAudioReminders.mockResolvedValue([reminder(...Array.from({ length: 25 }, (_, i) => i))]);
    await sweepAudioWaits();
    expect(posts()).toHaveLength(3);
    for (const content of posts()) expect(content.length).toBeLessThan(2000);
  });

  it("takes fewer to a message when their titles are long", async () => {
    const long = reminder(...Array.from({ length: 10 }, (_, i) => i));
    for (const session of long.sessions) session.title = "The Drowned Bell ".repeat(12);
    db.listAudioReminders.mockResolvedValue([long]);
    await sweepAudioWaits();
    expect(posts().length).toBeGreaterThan(1);
    for (const content of posts()) expect(content.length).toBeLessThanOrEqual(2000);
    const told = db.markAudioReminded.mock.calls.flatMap(([ids]) => ids as string[]);
    expect(told).toEqual(long.sessions.map(({ id }) => id));
  });

  it("isn't sent when someone subscribed just before", async () => {
    db.listAudioReminders.mockResolvedValueOnce([reminder(4)]).mockResolvedValueOnce([]);
    await sweepAudioWaits();
    expect(db.listAudioReminders).toHaveBeenLastCalledWith("c1");
    expect(posts()).toEqual([]);
  });

  it("is tried again when Discord refuses it", async () => {
    db.listAudioReminders.mockResolvedValue([reminder(4)]);
    const works = post;
    post = () => new Response("down", { status: 503 });
    await sweepAudioWaits();
    expect(db.markAudioReminded).not.toHaveBeenCalledWith(["session-4"]);
    post = works;
    await sweepAudioWaits();
    expect(posts()).toHaveLength(1);
    expect(db.markAudioReminded).toHaveBeenLastCalledWith(["session-4"]);
  });

  it("isn't repeated when only Discord's answer was lost", async () => {
    db.listAudioReminders.mockResolvedValue([reminder(4)]);
    const works = post;
    post = async (content) => {
      await works(content);
      throw new Error("socket hang up");
    };
    await sweepAudioWaits();
    expect(posts()).toHaveLength(1);
    post = works;
    // By now another session is due too: only that one is told.
    db.listAudioReminders.mockResolvedValue([reminder(4, 40)]);
    await sweepAudioWaits();
    expect(db.markAudioReminded).toHaveBeenCalledWith(["session-4"]);
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toContain("written up Session 40 ·");
  });
});

describe("waiting sessions whose audio may have expired", () => {
  const wait = { sessionId: "s1", runId: "r1", audioObjectKeys: ["a", "b"] };
  beforeEach(() => db.listExpiredWaits.mockResolvedValue([wait]));

  it("end once storage says that nothing is left", async () => {
    findMissing.mockResolvedValue(["a", "b"]);
    await sweepAudioWaits();
    expect(findMissing).toHaveBeenCalledWith("sessions/s1/", ["a", "b"], expect.any(Number));
    expect(db.endExpiredWait).toHaveBeenCalledWith(wait, "clips");
  });

  it("go on waiting while some is there, and storage is asked once a day", async () => {
    findMissing.mockResolvedValue(["a"]);
    await sweepAudioWaits();
    await sweepAudioWaits();
    expect(findMissing).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    await sweepAudioWaits();
    expect(findMissing).toHaveBeenCalledTimes(2);
    expect(db.endExpiredWait).not.toHaveBeenCalled();
  });

  it("go on waiting when storage can't say, and it is asked again the next hour", async () => {
    findMissing.mockRejectedValue(new Error("no answer"));
    await sweepAudioWaits();
    await sweepAudioWaits();
    expect(findMissing).toHaveBeenCalledTimes(2);
    expect(db.endExpiredWait).not.toHaveBeenCalled();
  });
});
