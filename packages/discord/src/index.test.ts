// What the process does on its way up, without Discord or a database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  keepLogPrivate: vi.fn(),
  limitQueries: vi.fn(),
  announceAudioLimit: vi.fn(),
  startJobQueue: vi.fn(),
  isDatabaseUnreachable: vi.fn(),
}));
const discord = vi.hoisted(() => ({ keepRegisteringCommands: vi.fn(), startBot: vi.fn() }));
const recovery = vi.hoisted(() => ({ recoverSessions: vi.fn() }));
vi.mock("@rainbot/db", () => db);
vi.mock("./discord.ts", () => discord);
vi.mock("./recovery.ts", () => recovery);
vi.mock("./gateway.ts", () => ({ leaveForgottenChannels: vi.fn() }));
vi.mock("./stop-report.ts", () => ({ finishStoppedNotices: vi.fn() }));
vi.mock("./unsaved-clips.ts", () => ({ startUnsavedClipRetries: vi.fn() }));
vi.mock("./reminders.ts", () => ({ startReminderScheduler: vi.fn() }));
const folders = vi.hoisted(() => ({
  watchDisks: vi.fn(),
  prepareRecordingsDirs: vi.fn(),
  checkRecordingsFolder: vi.fn(),
}));
vi.mock("./disk.ts", () => folders);
vi.mock("./folder-choice.ts", () => folders);
const notes = vi.hoisted(() => ({ keepBringingNotesHome: vi.fn() }));
vi.mock("./note-places.ts", () => notes);
vi.mock("./recordings-check.ts", () => folders);
vi.mock("./recording.ts", () => ({ getActiveSessions: vi.fn(), getEndings: vi.fn() }));
const shutdown = vi.fn(async () => {});
const createProcessShutdown = vi.hoisted(() => vi.fn());
vi.mock("./session-shutdown.ts", () => ({ createProcessShutdown }));

const bot = {};
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

beforeEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  unhandled.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  discord.startBot.mockResolvedValue({ bot });
  createProcessShutdown.mockReturnValue(shutdown);
  recovery.recoverSessions.mockResolvedValue({ retries: Promise.resolve() });
  // The process's own handlers would end the test run.
  const on = process.on.bind(process);
  vi.spyOn(process, "on").mockImplementation(((event: string) =>
    event === "unhandledRejection"
      ? on(event, onUnhandled)
      : process) as unknown as typeof process.on);
});
afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  vi.restoreAllMocks();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

// Nothing else would show that it is missing, until a network goes silent.
it("limits the bot's queries before anything can query", async () => {
  db.startJobQueue.mockResolvedValue(undefined);
  await import("./index.ts");
  await settle();
  expect(db.limitQueries).toHaveBeenCalledOnce();
  expect(db.keepLogPrivate).toHaveBeenCalledOnce();
  const [limited] = db.limitQueries.mock.invocationCallOrder;
  expect(db.keepLogPrivate.mock.invocationCallOrder[0]).toBeLessThan(limited!);
  for (const other of [
    db.startJobQueue,
    discord.keepRegisteringCommands,
    discord.startBot,
    recovery.recoverSessions,
  ]) {
    expect(other.mock.invocationCallOrder[0]).toBeGreaterThan(limited!);
  }
});

it("looks at the recordings folders before anything reads them", async () => {
  db.startJobQueue.mockResolvedValue(undefined);
  const disks = Promise.withResolvers<void>();
  folders.watchDisks.mockReturnValue(disks.promise);
  await Promise.all([
    import("./index.ts"),
    settle().then(() => {
      expect(folders.watchDisks).toHaveBeenCalledOnce();
      for (const later of [folders.prepareRecordingsDirs, discord.startBot]) {
        expect(later).not.toHaveBeenCalled();
      }
      disks.resolve();
    }),
  ]);
  await settle();
  expect(folders.checkRecordingsFolder).toHaveBeenCalledOnce();
  expect(notes.keepBringingNotesHome).toHaveBeenCalledOnce();
  const order = [
    folders.prepareRecordingsDirs,
    folders.checkRecordingsFolder,
    discord.startBot,
  ].map((call) => call.mock.invocationCallOrder[0]!);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
});

describe("starting without a database", () => {
  it.each([
    ["refuses connections", () => Promise.reject(new Error("connect ECONNREFUSED"))],
    ["never answers", () => new Promise(() => {})],
  ])("comes online and recovers when it %s", async (_how, start) => {
    db.startJobQueue.mockImplementation(start);
    db.isDatabaseUnreachable.mockReturnValue(true);
    await import("./index.ts");
    await settle();
    expect(discord.startBot).toHaveBeenCalledOnce();
    expect(recovery.recoverSessions).toHaveBeenCalledExactlyOnceWith(bot);
    expect(unhandled).toEqual([]);
  });

  it("records too when the queue fails for another reason, and logs it", async () => {
    const error = new Error("permission denied for schema pgboss");
    db.startJobQueue.mockRejectedValue(error);
    db.isDatabaseUnreachable.mockReturnValue(false);
    await import("./index.ts");
    await settle();
    expect(recovery.recoverSessions).toHaveBeenCalledExactlyOnceWith(bot);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("job queue"), error);
    expect(unhandled).toEqual([]);
  });
});

it("recovers sessions while Discord still refuses the commands", async () => {
  db.startJobQueue.mockResolvedValue(undefined);
  discord.keepRegisteringCommands.mockReturnValue(new Promise(() => {}));
  await import("./index.ts");
  await settle();
  expect(discord.keepRegisteringCommands).toHaveBeenCalledOnce();
  expect(recovery.recoverSessions).toHaveBeenCalledExactlyOnceWith(bot);
});

it("shuts down, to be restarted, when Discord won't have the bot back", async () => {
  db.startJobQueue.mockResolvedValue(undefined);
  await import("./index.ts");
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
  const [signal] = discord.keepRegisteringCommands.mock.lastCall as [AbortSignal];
  const [{ onGone }] = discord.startBot.mock.lastCall as [
    { onGone: (failure: string) => void; signal: AbortSignal },
  ];
  expect(discord.startBot).toHaveBeenCalledWith({ onGone, signal });
  onGone("Discord closed the connection for good.");
  expect(shutdown).toHaveBeenCalledExactlyOnceWith({
    failure: "Discord closed the connection for good.",
  });
  expect(signal.aborted).toBe(true);
});
