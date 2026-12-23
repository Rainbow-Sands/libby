import { afterEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const note = vi.hoisted(() => (name: string, result: unknown = undefined) => async () => {
  calls.push(name);
  return result;
});
vi.mock("@rainbot/db", () => ({
  limitQueries: () => calls.push("limitQueries"),
  startJobQueue: note("startJobQueue"),
}));
vi.mock("./discord.ts", () => ({
  registerCommands: note("registerCommands"),
  startBot: note("startBot", { bot: {} }),
}));
vi.mock("./gateway.ts", () => ({ leaveForgottenChannels: () => {} }));
vi.mock("./recovery.ts", () => ({ recoverSessions: note("recoverSessions") }));
vi.mock("./stop-report.ts", () => ({ finishStoppedNotices: note("finishStoppedNotices") }));
vi.mock("./unsaved-clips.ts", () => ({ startUnsavedClipRetries: () => {} }));
vi.mock("./reminders.ts", () => ({ startReminderScheduler: () => {} }));

const events = ["unhandledRejection", "SIGTERM", "SIGINT"] as const;
const before = new Map(events.map((event) => [event, process.listeners(event as "SIGTERM")]));
afterEach(() => {
  for (const event of events) {
    for (const listener of process.listeners(event as "SIGTERM")) {
      if (!before.get(event)!.includes(listener)) process.off(event, listener);
    }
  }
});

// Nothing else would show that it is missing, until a network goes silent.
it("limits the bot's queries before anything can query", async () => {
  await import("./index.ts");
  expect(calls[0]).toBe("limitQueries");
  expect(calls).toContain("recoverSessions");
});
