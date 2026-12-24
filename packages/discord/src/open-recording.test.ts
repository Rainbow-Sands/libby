import type { Client } from "discord.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const RecordingAlreadyOpenError = vi.hoisted(() => class extends Error {});
const RecordingIdUsedError = vi.hoisted(() => class extends Error {});
const db = vi.hoisted(() => ({
  getRecoverableSessionsForGuild: vi.fn(),
  isRecordedElsewhere: vi.fn(),
  isRecordingOpen: vi.fn(),
}));
const notice = vi.hoisted(() => ({ closeRecordingNotice: vi.fn() }));
const worker = vi.hoisted(() => ({
  startRecordingSession: vi.fn(),
  beginSessionShutdown: vi.fn(),
}));
const isDatabaseUnreachable = (error: Error) => error.message === "database down";
vi.mock("@rainbot/db", () => ({
  ...db,
  RecordingAlreadyOpenError,
  RecordingIdUsedError,
  isDatabaseUnreachable,
}));
vi.mock("./recording.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./recording.ts")>();
  return { ...actual, noteReplaced: vi.fn(actual.noteReplaced) };
});
vi.mock("@rainbot/worker", () => worker);
vi.mock("./recording-notice.ts", () => notice);
vi.mock("./stop-outcome.ts", () => ({ SAVING_NOTE: "Saving." }));
const recovery = vi.hoisted(() => ({ tryRecoveryNow: vi.fn() }));
vi.mock("./pending-recovery.ts", () => recovery);

const { openRecording, TURN_LIMIT_MS } = await import("./open-recording.ts");
const { OvertakenError } = await import("./start-attempt.ts");
const { getTakenOver, noteReplaced, noteStartedHere, setActiveSession, setTakenOver, wasReplaced } =
  await import("./recording.ts");

const input = {
  id: "2",
  runId: "run-2",
  guildId: "guild-1",
  channelId: "voice-1",
  campaignId: "campaign-1",
  sessionDir: "/media/2",
};
const client = {} as Client;
const attach = vi.fn();
const record = (sessionId: string) => setActiveSession("guild-1", { sessionId } as never);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  setActiveSession("guild-1", null);
  setTakenOver("1", null);
  db.isRecordedElsewhere.mockResolvedValue(false);
  worker.startRecordingSession.mockResolvedValue("run-2");
  db.getRecoverableSessionsForGuild.mockResolvedValue([
    { id: "0", runId: "run-0", status: "closing" },
    { id: "1", runId: "run-1", status: "recording" },
  ]);
});

it("moves on a session that nothing records, then opens the new one", async () => {
  worker.startRecordingSession.mockRejectedValueOnce(new RecordingAlreadyOpenError());
  worker.beginSessionShutdown.mockImplementation(async () => {
    // Recovery must not rejoin voice for it from here on.
    expect(getTakenOver("1")).toBe("starting");
  });
  await expect(openRecording(client, input, attach)).resolves.toBe(true);
  expect(worker.beginSessionShutdown).toHaveBeenCalledExactlyOnceWith("1", "run-1");
  expect(getTakenOver("1")).toBe("done");
  expect(attach).toHaveBeenCalledOnce();
  expect(wasReplaced("1")).toBe(true);
  // Its notice stops saying that Libby records.
  expect(notice.closeRecordingNotice).toHaveBeenCalledExactlyOnceWith(client, "run-1", "Saving.", {
    onlyIfSaying: [],
  });
  // Recovery may be waiting for its next try.
  expect(recovery.tryRecoveryNow).toHaveBeenCalledExactlyOnceWith("guild-1");
});

afterEach(() => vi.useRealTimers());

it("never takes over a session that another process records", async () => {
  worker.startRecordingSession.mockRejectedValue(new RecordingAlreadyOpenError());
  db.isRecordedElsewhere.mockResolvedValue(true);
  await expect(openRecording(client, input, attach)).resolves.toBe(false);
  expect(db.isRecordedElsewhere).toHaveBeenCalledExactlyOnceWith("1", expect.any(Number));
  expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  expect(notice.closeRecordingNotice).not.toHaveBeenCalled();
});

it("takes over a session of its own, however lately it beat", async () => {
  noteStartedHere("own");
  db.isRecordedElsewhere.mockResolvedValue(true);
  db.getRecoverableSessionsForGuild.mockResolvedValue([
    { id: "own", runId: "run-own", status: "recording" },
  ]);
  worker.startRecordingSession.mockRejectedValueOnce(new RecordingAlreadyOpenError());
  await expect(openRecording(client, input, attach)).resolves.toBe(true);
  expect(worker.beginSessionShutdown).toHaveBeenCalledExactlyOnceWith("own", "run-own");
});

it("doesn't attach when another recording began while it was saved", async () => {
  worker.startRecordingSession.mockImplementation(async () => record("1"));
  await expect(openRecording(client, input, attach)).rejects.toThrow("another recording");
  expect(attach).not.toHaveBeenCalled();
});

it.each(["insert", "takeover"])(
  "lets the next /start go ahead when the first one's %s gets no answer",
  async (silent) => {
    vi.useFakeTimers();
    let answer!: () => void;
    const silence = new Promise<void>((resolve) => (answer = resolve));
    if (silent === "insert") worker.startRecordingSession.mockReturnValueOnce(silence);
    else {
      worker.startRecordingSession.mockRejectedValueOnce(new RecordingAlreadyOpenError());
      worker.beginSessionShutdown.mockReturnValueOnce(silence);
    }
    attach.mockImplementation(() => record("3"));
    const late = vi.fn();
    const first = openRecording(client, input, late);
    first.catch(() => undefined);
    const second = openRecording(client, { ...input, id: "3", runId: "run-3" }, attach);
    const third = openRecording(client, { ...input, id: "4", runId: "run-4" }, late);
    await vi.advanceTimersByTimeAsync(TURN_LIMIT_MS);
    await expect(second).resolves.toBe(true);
    await expect(third).resolves.toBe(false);

    // Its session has to be closed, so it doesn't say that nothing was written.
    answer();
    await expect(first).rejects.toThrow("went ahead");
    expect(late).not.toHaveBeenCalled();
    expect(attach).toHaveBeenCalledOnce();
  },
);

it("goes by time passed, not the clock, for how long a /start may take", async () => {
  vi.useFakeTimers();
  const { promise: saved, resolve: save } = Promise.withResolvers<void>();
  worker.startRecordingSession.mockReturnValueOnce(saved);
  const first = openRecording(client, input, () => record("2"));
  const second = openRecording(client, { ...input, id: "3", runId: "run-3" }, attach);
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(Date.now() + 3_600_000);
  await vi.advanceTimersByTimeAsync(TURN_LIMIT_MS - 1_000);
  save();
  await expect(first).resolves.toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(second).resolves.toBe(false);
  expect(worker.startRecordingSession).toHaveBeenCalledOnce();
});

it("goes by time passed, not the clock, for how fast the database answers", async () => {
  vi.useFakeTimers();
  worker.startRecordingSession.mockReturnValueOnce(new Promise(() => {}));
  db.getRecoverableSessionsForGuild.mockImplementation(() => answersAfter(100, []));
  void openRecording(client, input, vi.fn());
  const next = vi.fn();
  void openRecording(client, { ...input, id: "3", runId: "run-3" }, attach).then(next);
  await vi.advanceTimersByTimeAsync(50);
  // While the database is answering.
  vi.setSystemTime(Date.now() + 3_600_000);
  await vi.advanceTimersByTimeAsync(TURN_LIMIT_MS + 1_000);
  expect(next).toHaveBeenCalledExactlyOnceWith(true);
});

it("never takes over from the /start that went ahead", async () => {
  vi.useFakeTimers();
  let list!: (rows: unknown[]) => void;
  worker.startRecordingSession.mockRejectedValueOnce(new RecordingAlreadyOpenError());
  db.getRecoverableSessionsForGuild.mockReturnValueOnce(new Promise((resolve) => (list = resolve)));
  const first = openRecording(client, input, attach);
  first.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  // Inserted, and not attached yet.
  let inserted!: () => void;
  worker.startRecordingSession.mockReturnValueOnce(new Promise((r) => (inserted = () => r("3"))));
  const second = openRecording(client, { ...input, id: "3", runId: "run-3" }, attach);
  await vi.advanceTimersByTimeAsync(TURN_LIMIT_MS);
  list([{ id: "3", runId: "run-3", status: "recording" }]);
  await expect(first).rejects.toThrow("went ahead");
  expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  inserted();
  await expect(second).resolves.toBe(true);
});

const answersAfter = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

it.each([400, 1_500, 6_000])(
  "never cuts short a /start that is only slow, with %d ms for each answer",
  async (ms) => {
    vi.useFakeTimers();
    db.getRecoverableSessionsForGuild.mockImplementation(() => answersAfter(ms, []));
    worker.startRecordingSession.mockImplementation(() => answersAfter(15 * ms, "run-2"));
    attach.mockImplementation(() => record("2"));
    const first = openRecording(client, input, attach);
    const others = ["3", "4"].map((id) =>
      openRecording(client, { ...input, id, runId: `run-${id}` }, vi.fn()),
    );
    await vi.advanceTimersByTimeAsync(15 * ms);
    await expect(first).resolves.toBe(true);
    await expect(Promise.all(others)).resolves.toEqual([false, false]);
    expect(worker.startRecordingSession).toHaveBeenCalledOnce();
  },
);

it("never cuts short a /start that went ahead of a silent one", async () => {
  vi.useFakeTimers();
  worker.startRecordingSession.mockReturnValueOnce(new Promise(() => undefined));
  openRecording(client, input, attach).catch(() => undefined);
  worker.startRecordingSession.mockReturnValueOnce(answersAfter(25_000, "run-3"));
  attach.mockImplementation(() => record("3"));
  const second = openRecording(client, { ...input, id: "3", runId: "run-3" }, attach);
  const third = openRecording(client, { ...input, id: "4", runId: "run-4" }, vi.fn());
  await vi.advanceTimersByTimeAsync(25_000);
  await expect(second).resolves.toBe(true);
  await expect(third).resolves.toBe(false);
});

it("asks again whether the database is only slow, when that gets no answer either", async () => {
  vi.useFakeTimers();
  worker.startRecordingSession.mockReturnValueOnce(new Promise(() => undefined));
  openRecording(client, input, attach).catch(() => undefined);
  db.getRecoverableSessionsForGuild.mockReturnValueOnce(new Promise(() => undefined));
  const second = openRecording(client, { ...input, id: "3", runId: "run-3" }, attach);
  await vi.advanceTimersByTimeAsync(2 * TURN_LIMIT_MS);
  await expect(second).resolves.toBe(true);
});

it("keeps the next /start waiting when an older one ends late", async () => {
  vi.useFakeTimers();
  let answer!: () => void;
  worker.startRecordingSession.mockReturnValueOnce(new Promise<void>((r) => (answer = r)));
  const first = openRecording(client, input, attach);
  first.catch(() => undefined);
  worker.startRecordingSession.mockReturnValueOnce(answersAfter(20_000, "run-3"));
  attach.mockImplementation(() => record("3"));
  const second = openRecording(client, { ...input, id: "3", runId: "run-3" }, attach);
  await vi.advanceTimersByTimeAsync(TURN_LIMIT_MS);
  answer();
  await expect(first).rejects.toThrow("went ahead");
  const third = openRecording(client, { ...input, id: "4", runId: "run-4" }, vi.fn());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(worker.startRecordingSession).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(20_000);
  await expect(second).resolves.toBe(true);
  await expect(third).resolves.toBe(false);
});

it("leaves an earlier recording to recovery when it can't be moved on", async () => {
  worker.startRecordingSession.mockRejectedValueOnce(new RecordingAlreadyOpenError());
  worker.beginSessionShutdown.mockRejectedValue(new Error("database down"));
  await expect(openRecording(client, input, attach)).rejects.toThrow("database down");
  expect(getTakenOver("1")).toBeNull();
  expect(attach).not.toHaveBeenCalled();
});

it("does nothing when recovery gets back to the earlier recording first", async () => {
  worker.startRecordingSession.mockRejectedValue(new RecordingAlreadyOpenError());
  const rows = await db.getRecoverableSessionsForGuild();
  db.getRecoverableSessionsForGuild.mockImplementation(async () => {
    record("1");
    return rows;
  });
  await expect(openRecording(client, input, attach)).resolves.toBe(false);
  expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  expect(getTakenOver("1")).toBeNull();
});

it("goes on with a session of its own whose answer was lost", async () => {
  worker.startRecordingSession.mockRejectedValue(new RecordingAlreadyOpenError());
  db.isRecordingOpen.mockImplementation(async (id, runId) => id === "2" && runId === "run-2");
  await expect(openRecording(client, input, attach)).resolves.toBe(true);
  expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  expect(attach).toHaveBeenCalledOnce();
});

it("remembers what it took over in earlier tries, until something records", async () => {
  for (const id of ["taken", "also-taken"]) {
    db.getRecoverableSessionsForGuild.mockResolvedValueOnce([
      { id, runId: `run-${id}`, status: "recording" },
    ]);
    worker.startRecordingSession
      .mockRejectedValueOnce(new RecordingAlreadyOpenError())
      .mockRejectedValueOnce(new Error("database down"));
    await expect(openRecording(client, input, attach)).rejects.toThrow("database down");
    expect(wasReplaced(id)).toBe(false);
  }
  await expect(openRecording(client, input, attach)).resolves.toBe(true);
  // The next recording took over nothing.
  await expect(openRecording(client, { ...input, id: "3" }, attach)).resolves.toBe(true);
  expect(vi.mocked(noteReplaced).mock.calls).toEqual([["taken"], ["also-taken"]]);
});

it("leaves the one that took over its own session alone", async () => {
  worker.startRecordingSession.mockRejectedValue(new RecordingIdUsedError());
  await expect(openRecording(client, input, attach)).rejects.toThrow(OvertakenError);
  expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
});

it("gives a second /start its turn when the first one fails", async () => {
  worker.startRecordingSession.mockRejectedValueOnce(new Error("bad row"));
  attach.mockImplementation(() => record("3"));
  const first = openRecording(client, input, attach);
  const second = openRecording(client, { ...input, id: "3", runId: "run-3" }, attach);
  await expect(first).rejects.toThrow("bad row");
  await expect(second).resolves.toBe(true);
  await expect(openRecording(client, input, attach)).resolves.toBe(false);
  expect(attach).toHaveBeenCalledOnce();
});

it("doesn't end what Libby waits for once a later /start went ahead", async () => {
  vi.useFakeTimers();
  record("1");
  const names = Promise.withResolvers<void>();
  const ended = vi.fn();
  const late = openRecording(client, input, attach, async (_waiting, check) => {
    await names.promise;
    check();
    ended();
    return true;
  });
  const refused = expect(late).rejects.toThrow();
  const next = openRecording(client, { ...input, id: "3" }, attach);
  await vi.advanceTimersByTimeAsync(TURN_LIMIT_MS);
  await expect(next).resolves.toBe(false);
  names.resolve();
  await refused;
  expect(ended).not.toHaveBeenCalled();
});
