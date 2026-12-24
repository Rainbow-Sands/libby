import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const worker = vi.hoisted(() => ({ done: Promise.resolve() }));
vi.mock("@rainbot/db", () => ({
  keepLogPrivate: () => void calls.push("keepLogPrivate"),
  limitQueries: () => void calls.push("limitQueries"),
  announceAudioLimit: async () => void calls.push("announceAudioLimit"),
}));
vi.mock("./session-worker.ts", () => ({
  runSessionWorker: async () => {
    calls.push("runSessionWorker");
    await worker.done;
  },
}));

let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.resetModules();
  calls.length = 0;
  worker.done = Promise.resolve();
  exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const signal of ["SIGTERM", "SIGINT"]) process.removeAllListeners(signal);
});

it("keeps its log private and limits its queries before the first one", async () => {
  await import("./worker.ts");
  expect(calls).toEqual([
    "keepLogPrivate",
    "limitQueries",
    "announceAudioLimit",
    "runSessionWorker",
  ]);
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
});

it("exits 25 seconds after the stop signal, whatever the worker still waits for", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  worker.done = new Promise(() => {});
  void import("./worker.ts");
  await vi.waitFor(() => expect(calls).toContain("runSessionWorker"));
  process.emit("SIGTERM");
  vi.advanceTimersByTime(24_900);
  expect(exit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(200);
  vi.useRealTimers();
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
});
