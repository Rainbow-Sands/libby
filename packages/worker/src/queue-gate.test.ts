import { describe, expect, it, vi } from "vitest";
import { QueueGate, startGatedLoops } from "./queue-gate.ts";

const running = new AbortController().signal;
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
      running,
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
    const gate = new QueueGate(start, async () => undefined, running);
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
    const gate = new QueueGate(start, async () => undefined, running);
    await gate.set(false);
    await gate.set(true);
    await gate.set(true);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("doesn't start again once this worker is told to stop", async () => {
    const start = vi.fn(async () => undefined);
    const jobs = Promise.withResolvers<void>();
    const shutdown = new AbortController();
    // A gate that didn't look for the stop would go round here for ever.
    const stop = vi.fn(() =>
      stop.mock.calls.length < 5 ? jobs.promise : Promise.reject(new Error("goes round for ever")),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const gate = new QueueGate(start, stop, shutdown.signal);
    const turn = gate.set(false);
    void gate.set(true);
    // The stop comes while its last job still runs.
    shutdown.abort();
    jobs.resolve();
    await turn;
    await gate.set(true);
    expect(start).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("a queue with several loops", () => {
  it("starts a loop again while another's long job still runs", async () => {
    const long = Promise.withResolvers<void>();
    let loops = 0;
    const startLoop = vi.fn(async () => [`loop-${++loops}`]);
    const offWork = vi.fn(async (_name: string, options?: { id?: string }) => {
      if (options?.id === "loop-1") await long.promise;
    });
    const gates = await startGatedLoops({ offWork }, "runs", 2, startLoop, running);
    expect(startLoop).toHaveBeenCalledTimes(2);

    const turns = gates.map((gate) => gate.set(false));
    for (const gate of gates) void gate.set(true);
    await settle();
    expect(offWork.mock.calls.map(([, options]) => options?.id)).toEqual(["loop-1", "loop-2"]);
    expect(startLoop).toHaveBeenCalledTimes(3);
    long.resolve();
    await Promise.all(turns);
    expect(startLoop).toHaveBeenCalledTimes(4);

    // The loops it started since are the ones it stops next.
    await Promise.all(gates.map((gate) => gate.set(false)));
    expect(
      offWork.mock.calls
        .slice(2)
        .map(([, options]) => options?.id)
        .toSorted(),
    ).toEqual(["loop-3", "loop-4"]);
  });
});
