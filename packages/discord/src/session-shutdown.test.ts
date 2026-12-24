import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProcessShutdown, finishActiveActivations } from "./session-shutdown.ts";

function deferred() {
  let resolve: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: resolve! };
}

describe("finishActiveActivations", () => {
  it("starts every activation finalizer and waits for all of them", async () => {
    const first = deferred();
    const second = deferred();
    const calls: string[] = [];

    let finished = false;
    const flushing = finishActiveActivations([
      {
        finish: () => {
          calls.push("first");
          return first.promise;
        },
      },
      {
        finish: () => {
          calls.push("second");
          return second.promise;
        },
      },
    ]).then(() => {
      finished = true;
    });

    expect(calls).toEqual(["first", "second"]);
    first.resolve();
    await Promise.resolve();
    expect(finished).toBe(false);

    second.resolve();
    await flushing;
    expect(finished).toBe(true);
  });

  it("one failed finalizer does not prevent the others from finishing", async () => {
    const remaining = deferred();
    let remainingStarted = false;

    const flushing = finishActiveActivations([
      { finish: () => Promise.reject(new Error("broken activation")) },
      {
        finish: () => {
          remainingStarted = true;
          return remaining.promise;
        },
      },
    ]);

    expect(remainingStarted).toBe(true);
    remaining.resolve();
    await expect(flushing).resolves.toBeUndefined();
  });
});

describe("finishActiveActivations deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("aborts a clip that never finalizes without blocking the others", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const healthy = deferred();
    const stuck = deferred();
    let healthyDone = false;
    let aborted = false;

    let finished = false;
    const flushing = finishActiveActivations(
      [
        {
          finish: () => stuck.promise,
          abort: () => {
            aborted = true;
            stuck.resolve();
          },
        },
        {
          finish: () =>
            healthy.promise.then(() => {
              healthyDone = true;
            }),
        },
      ],
      { timeoutMs: 30_000, abortGraceMs: 5_000 },
    ).then(() => {
      finished = true;
    });

    healthy.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(healthyDone).toBe(true);
    expect(aborted).toBe(false);
    expect(finished).toBe(false);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(aborted).toBe(true);
    await flushing;
    expect(finished).toBe(true);
  });

  it("gives up on an aborted clip that still never settles", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let aborted = false;
    let finished = false;
    const flushing = finishActiveActivations(
      [
        {
          finish: () => new Promise<void>(() => {}),
          abort: () => {
            aborted = true;
          },
        },
      ],
      { timeoutMs: 30_000, abortGraceMs: 5_000 },
    ).then(() => {
      finished = true;
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(aborted).toBe(true);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await flushing;
    expect(finished).toBe(true);
  });
});

describe("createProcessShutdown", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("suspends every session, then disconnects, then exits cleanly", async () => {
    const order: string[] = [];
    const first = deferred();
    const second = deferred();
    const exit = vi.fn((code: number) => order.push(`exit ${code}`));
    vi.spyOn(console, "log").mockImplementation(() => {});

    const active = [
      { suspend: () => (order.push("suspend 1"), first.promise) },
      { suspend: () => (order.push("suspend 2"), second.promise) },
    ];
    const shutdown = createProcessShutdown({
      sessions: () => active,
      disconnect: () => {
        order.push("disconnect");
      },
      exit,
    });

    const done = shutdown("SIGTERM");
    // Both sessions save their clips in parallel.
    expect(order).toEqual(["suspend 1", "suspend 2"]);
    first.resolve();
    await Promise.resolve();
    expect(exit).not.toHaveBeenCalled();

    second.resolve();
    await done;
    expect(order).toEqual(["suspend 1", "suspend 2", "disconnect", "exit 0"]);
  });

  it("waits for a session already being ended, however it goes", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();
    let fail!: (error: Error) => void;
    const endings = [new Promise<void>((_, reject) => (fail = reject))];
    const shutdown = createProcessShutdown({
      sessions: () => [],
      endings: () => endings,
      disconnect: () => {},
      exit,
    });

    const done = shutdown("SIGTERM");
    await new Promise((resolve) => setImmediate(resolve));
    expect(exit).not.toHaveBeenCalled();
    fail(new Error("database down"));
    await done;
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("exits after the deadline when clips are still saving", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();
    const disconnect = vi.fn();

    const stuck = [{ suspend: () => new Promise<void>(() => {}) }];
    const shutdown = createProcessShutdown({
      sessions: () => stuck,
      disconnect,
      exit,
      timeoutMs: 1_000,
    });

    const done = shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(disconnect).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("a failing session or disconnect does not stop the exit", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();
    const healthy = vi.fn(async () => {});

    const active = [
      {
        suspend: () => {
          throw new Error("broken session");
        },
      },
      { suspend: healthy },
    ];
    const shutdown = createProcessShutdown({
      sessions: () => active,
      disconnect: async () => {
        throw new Error("gateway gone");
      },
      exit,
    });

    await shutdown("SIGINT");
    expect(healthy).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("a second signal exits immediately", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();
    const suspend = vi.fn(() => new Promise<void>(() => {}));
    const active = [{ suspend }];

    let clock = 0;
    const shutdown = createProcessShutdown({
      sessions: () => active,
      disconnect: () => {},
      exit,
      now: () => clock,
    });

    void shutdown("SIGTERM");
    clock = 5_000;
    await shutdown("SIGTERM");
    expect(exit).toHaveBeenCalledWith(1);
    expect(suspend).toHaveBeenCalledOnce();
  });

  it("ignores a repeat that arrives with the first signal (node --watch forwarding Ctrl-C)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.fn();
    const saving = deferred();
    let clock = 0;
    const active = [{ suspend: () => saving.promise }];
    const shutdown = createProcessShutdown({
      sessions: () => active,
      disconnect: () => {},
      exit,
      now: () => clock,
    });

    const done = shutdown("SIGINT");
    clock = 200;
    await shutdown("SIGTERM");
    expect(exit).not.toHaveBeenCalled();

    saving.resolve();
    await done;
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  describe("when Discord won't have the bot back", () => {
    const failure = "Discord closed the connection for good.";
    let clock = 0;
    const exit = vi.fn();
    const suspend = vi.fn<() => Promise<void>>();
    const start = () =>
      createProcessShutdown({
        sessions: () => [active],
        disconnect: () => {},
        exit,
        now: () => clock,
      });
    const active = { suspend };
    let saving: ReturnType<typeof deferred>;

    beforeEach(() => {
      vi.resetAllMocks();
      clock = 0;
      saving = deferred();
      suspend.mockReturnValue(saving.promise);
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("saves the clips, says why, and exits with 1 to be restarted", async () => {
      const done = start()({ failure });
      expect(suspend).toHaveBeenCalledOnce();
      expect(exit).not.toHaveBeenCalled();
      saving.resolve();
      await done;
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(failure));
    });

    it("changes nothing about a shutdown under way", async () => {
      const shutdown = start();
      const done = shutdown("SIGTERM");
      clock = 5_000;
      await shutdown({ failure });
      expect(exit).not.toHaveBeenCalled();
      saving.resolve();
      await done;
      expect(exit).toHaveBeenCalledExactlyOnceWith(0);
      expect(console.error).not.toHaveBeenCalled();
    });

    it("goes on saving when a deploy comes in then, and exits at once on the next signal", async () => {
      const shutdown = start();
      void shutdown({ failure });
      clock = 5_000;
      await shutdown("SIGTERM");
      expect(exit).not.toHaveBeenCalled();
      clock = 10_000;
      await shutdown("SIGTERM");
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(suspend).toHaveBeenCalledOnce();
    });
  });

  it("suspends a session attached while shutdown is saving clips", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.fn();
    const saving = deferred();
    const late = vi.fn(async () => {});
    const first = { suspend: vi.fn(() => saving.promise) };
    const active = [first];
    const shutdown = createProcessShutdown({
      sessions: () => active,
      disconnect: () => {},
      exit,
    });

    const done = shutdown("SIGTERM");
    active.push({ suspend: late });
    saving.resolve();
    await done;
    expect(first.suspend).toHaveBeenCalledOnce();
    expect(late).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });
});
