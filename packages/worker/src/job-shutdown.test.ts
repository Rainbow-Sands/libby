import { describe, expect, it, vi } from "vitest";
import type { ActiveJob } from "@rainbot/db";
import { ActiveJobs, drainAndStop } from "./job-shutdown.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function setup(handlerDone: Promise<void>) {
  const active = new ActiveJobs();
  const calls: string[] = [];
  const released: ActiveJob[][] = [];
  const running = active.run("advance-processing-run", { id: "job-1", retryCount: 4 }, async () => {
    await handlerDone;
  });
  const deps = {
    queues: ["advance-processing-run", "transcribe-segment"],
    active,
    // offWork resolves once the queue's handlers have finished, as pg-boss does.
    offWork: vi.fn(async (name: string) => {
      calls.push(`offWork:${name}`);
      if (name === "advance-processing-run") await running;
    }),
    releaseActiveJobs: vi.fn(async (jobs: ActiveJob[]) => {
      calls.push("release");
      released.push(jobs);
      return jobs.length;
    }),
    stop: vi.fn(async () => {
      calls.push("stop");
    }),
    drainMs: 20,
    settleMs: 5,
    answerMs: 1_000,
  };
  return { active, calls, released, running, deps };
}

describe("drainAndStop", () => {
  it("releases a job still running after the drain window, at the attempt it holds, before stopping", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const handler = deferred();
    const { calls, released, deps } = setup(handler.promise);

    await drainAndStop(deps);

    expect(released).toEqual([[{ name: "advance-processing-run", id: "job-1", retryCount: 4 }]]);
    expect(calls.slice(-2)).toEqual(["release", "stop"]);
    handler.resolve();
  });

  it("releases nothing when every handler finishes in the window", async () => {
    const handler = deferred();
    const { deps, running } = setup(handler.promise);
    setTimeout(handler.resolve, 1);

    await drainAndStop({ ...deps, drainMs: 5_000 });
    await running;

    expect(deps.releaseActiveJobs).not.toHaveBeenCalled();
    expect(deps.stop).toHaveBeenCalledOnce();
  });

  it("releases a job whose handler started after the first pass, from a fetch already in flight", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const handler = deferred();
    const late = deferred();
    const { active, released, deps } = setup(handler.promise);
    deps.releaseActiveJobs.mockImplementation(async (jobs: ActiveJob[]) => {
      released.push(jobs);
      if (released.length === 1) {
        void active.run("transcribe-segment", { id: "job-2", retryCount: 1 }, () => late.promise);
      }
      return jobs.length;
    });

    await drainAndStop(deps);

    expect(released).toEqual([
      [{ name: "advance-processing-run", id: "job-1", retryCount: 4 }],
      [{ name: "transcribe-segment", id: "job-2", retryCount: 1 }],
    ]);
    expect(deps.stop).toHaveBeenCalledOnce();
    handler.resolve();
    late.resolve();
  });

  it("marks the jobs it hands back as released while their handlers finish", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const handler = deferred();
    const { active, running, deps } = setup(handler.promise);
    let duringRelease: boolean | undefined;
    deps.releaseActiveJobs.mockImplementation(async (jobs: ActiveJob[]) => {
      duringRelease = active.released("advance-processing-run", "job-1");
      return jobs.length;
    });

    await drainAndStop(deps);

    expect(duringRelease).toBe(true);
    expect(active.released("advance-processing-run", "job-1")).toBe(true);
    handler.resolve();
    await running;
    expect(active.released("advance-processing-run", "job-1")).toBe(false);
  });

  it("does not mark jobs released when releasing fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = deferred();
    const { active, deps } = setup(handler.promise);
    deps.releaseActiveJobs.mockRejectedValue(new Error("connection lost"));

    await drainAndStop(deps);

    expect(active.released("advance-processing-run", "job-1")).toBe(false);
    handler.resolve();
  });

  it("still stops when releasing fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = deferred();
    const { deps } = setup(handler.promise);
    deps.releaseActiveJobs.mockRejectedValueOnce(new Error("connection lost"));

    await drainAndStop(deps);

    expect(deps.stop).toHaveBeenCalledOnce();
    handler.resolve();
  });
});

const never = () => new Promise<never>(() => {});

describe("a shutdown while the database is silent", () => {
  it("ends all the same, without the jobs handed back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = deferred();
    const { active, deps } = setup(handler.promise);
    deps.releaseActiveJobs.mockImplementation(never);
    deps.stop.mockImplementation(never);

    await drainAndStop({ ...deps, answerMs: 20 });

    expect(deps.stop).toHaveBeenCalledOnce();
    // Nobody knows whether they were.
    expect(active.released("advance-processing-run", "job-1")).toBe(false);
    handler.resolve();
  });
});

describe("ActiveJobs", () => {
  it("forgets a job once its handler settles, even when it throws", async () => {
    const active = new ActiveJobs();
    await expect(
      active.run("q", { id: "a", retryCount: 0 }, async () => {
        expect(active.list()).toEqual([{ name: "q", id: "a", retryCount: 0 }]);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(active.list()).toEqual([]);
  });
});
