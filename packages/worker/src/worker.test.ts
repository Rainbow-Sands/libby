import { expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("@rainbot/db", () => ({ limitQueries: () => void calls.push("limitQueries") }));
vi.mock("./session-worker.ts", () => ({
  runSessionWorker: async () => void calls.push("runSessionWorker"),
}));

it("limits its queries before the first one", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  await import("./worker.ts");
  expect(calls).toEqual(["limitQueries", "runSessionWorker"]);
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  exit.mockRestore();
});
