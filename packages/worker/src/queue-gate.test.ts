import { describe, expect, it, vi } from "vitest";
import { QueueGate } from "./queue-gate.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("a queue this worker leaves to others", () => {
  it("starts again only once the jobs from before are finished", async () => {
    const steps: string[] = [];
    const jobs = Promise.withResolvers<void>();
    const gate = new QueueGate(
      async () => void steps.push("start"),
      () => {
        steps.push("stop");
        return jobs.promise;
      },
    );
    await gate.set(true);
    expect(steps).toEqual([]);

    const turn = gate.set(false);
    await gate.set(true);
    await gate.set(false);
    await gate.set(true);
    await settle();
    // A long job is still running.
    expect(steps).toEqual(["stop"]);
    jobs.resolve();
    await turn;
    expect(steps).toEqual(["stop", "start"]);
  });

  it("stays shut when the storage goes again meanwhile", async () => {
    const start = vi.fn(async () => undefined);
    const gate = new QueueGate(start, async () => undefined);
    const turn = gate.set(false);
    void gate.set(true);
    void gate.set(false);
    await turn;
    expect(start).not.toHaveBeenCalled();
    await gate.set(true);
    expect(start).toHaveBeenCalledOnce();
  });

  it("tries again with the next check when it couldn't start", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const start = vi.fn(async () => undefined);
    start.mockRejectedValueOnce(new Error("database gone"));
    const gate = new QueueGate(start, async () => undefined);
    await gate.set(false);
    await gate.set(true);
    await gate.set(true);
    expect(start).toHaveBeenCalledTimes(2);
  });
});
