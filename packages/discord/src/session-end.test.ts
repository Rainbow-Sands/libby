import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionEnder,
  SessionShutdownIncompleteError,
  type SessionEndSteps,
} from "./session-end.ts";

// A fake session whose database fails the first `failures` calls of each
// transition (Infinity: always fails). Records the order steps ran in.
function fakeSession({ beginFailures = 0, finishFailures = 0 } = {}) {
  const calls: string[] = [];
  const db = { status: "recording" as "recording" | "closing" | "transcribing" };
  let beginAttempts = 0;
  let finishAttempts = 0;
  const inVoice = { value: true };
  const steps: SessionEndSteps = {
    stopListening: () => void calls.push("stopListening"),
    waitForRegistrations: async () => void calls.push("waitForRegistrations"),
    beginShutdown: async () => {
      calls.push("beginShutdown");
      if (beginAttempts++ < beginFailures) throw new Error("database unavailable");
      if (db.status === "recording") db.status = "closing";
    },
    finishActivations: async () => void calls.push("finishActivations"),
    releaseVoice: () => {
      calls.push("releaseVoice");
      inVoice.value = false;
    },
    waitForUploads: async () => void calls.push("waitForUploads"),
    saveLeftoverClips: async () => void calls.push("saveLeftoverClips"),
    finishShutdown: async () => {
      calls.push("finishShutdown");
      if (finishAttempts++ < finishFailures) throw new Error("database unavailable");
      if (db.status === "closing") db.status = "transcribing";
    },
    removeSavedClips: async () => void calls.push("removeSavedClips"),
  };
  return { steps, calls, db, inVoice };
}

const options = { retryDelaysMs: [10, 20, 40], sleep: async () => {} };

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("createSessionEnder", () => {
  it("runs the shutdown steps in order", async () => {
    const session = fakeSession();
    await createSessionEnder(session.steps, options).end();

    expect(session.calls).toEqual([
      "stopListening",
      "finishActivations",
      "releaseVoice",
      "waitForRegistrations",
      "beginShutdown",
      "waitForUploads",
      "saveLeftoverClips",
      "finishShutdown",
      "removeSavedClips",
    ]);
    expect(session.db.status).toBe("transcribing");
  });

  it("retries database transitions that fail a few times, with backoff", async () => {
    const session = fakeSession({ beginFailures: 2, finishFailures: 3 });
    const sleep = vi.fn(async (_ms: number) => {});

    await createSessionEnder(session.steps, { ...options, sleep }).end();

    expect(session.calls.filter((c) => c === "beginShutdown")).toHaveLength(3);
    expect(session.calls.filter((c) => c === "finishShutdown")).toHaveLength(4);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([10, 20, 10, 20, 40]);
    expect(session.db.status).toBe("transcribing");
    expect(session.inVoice.value).toBe(false);
  });

  it("still leaves voice when the database always fails, and leaves the row for recovery", async () => {
    const session = fakeSession({ beginFailures: Infinity });
    const ender = createSessionEnder(session.steps, options);

    await expect(ender.end()).rejects.toBeInstanceOf(SessionShutdownIncompleteError);

    expect(session.calls.filter((c) => c === "beginShutdown")).toHaveLength(4);
    // Clips are still finalized and the bot leaves voice.
    expect(session.calls).toContain("finishActivations");
    expect(session.inVoice.value).toBe(false);
    // The session is not closed: startup recovery picks up a `recording` row.
    expect(session.calls).not.toContain("finishShutdown");
    expect(session.db.status).toBe("recording");
  });

  it("does not cache a failed shutdown: a later end() resumes it", async () => {
    let beginFailures = Infinity;
    const session = fakeSession();
    const begin = session.steps.beginShutdown;
    let attempts = 0;
    session.steps.beginShutdown = async () => {
      if (attempts++ < beginFailures) throw new Error("database unavailable");
      await begin();
    };
    const ender = createSessionEnder(session.steps, options);

    await expect(ender.end()).rejects.toThrow(SessionShutdownIncompleteError);
    beginFailures = 0;
    session.calls.length = 0;
    await ender.end();

    // Voice and clips were already handled; only the remaining steps run.
    expect(session.calls).toEqual([
      "waitForRegistrations",
      "beginShutdown",
      "waitForUploads",
      "saveLeftoverClips",
      "finishShutdown",
      "removeSavedClips",
    ]);
    expect(session.db.status).toBe("transcribing");

    // A finished shutdown does nothing more.
    session.calls.length = 0;
    await ender.end();
    expect(session.calls).toEqual([]);
  });

  it("leaves a closing row for recovery when finishing always fails, and retries it later", async () => {
    const session = fakeSession({ finishFailures: 4 });
    const ender = createSessionEnder(session.steps, options);

    await expect(ender.end()).rejects.toBeInstanceOf(SessionShutdownIncompleteError);
    expect(session.db.status).toBe("closing");
    expect(session.inVoice.value).toBe(false);
    expect(session.calls.at(-1)).toBe("removeSavedClips");

    await ender.end();
    expect(session.db.status).toBe("transcribing");
    expect(session.calls.filter((c) => c === "beginShutdown")).toHaveLength(1);
    expect(session.calls.filter((c) => c === "releaseVoice")).toHaveLength(1);
  });

  it("does not close the session until the database knows every clip", async () => {
    const { steps, calls, db } = fakeSession();
    let failures = 2;
    steps.saveLeftoverClips = async () => {
      calls.push("saveLeftoverClips");
      if (failures-- > 0) throw new Error("database unavailable");
    };
    await createSessionEnder(steps, options).end();
    expect(calls.filter((call) => /Leftover|finishShutdown/.test(call))).toEqual([
      "saveLeftoverClips",
      "saveLeftoverClips",
      "saveLeftoverClips",
      "finishShutdown",
    ]);
    expect(db.status).toBe("transcribing");
  });

  it("leaves the session closing while a clip can't be registered, and finishes later", async () => {
    const { steps, db } = fakeSession();
    let down = true;
    steps.saveLeftoverClips = async () => {
      if (down) throw new Error("database unavailable");
    };
    const ender = createSessionEnder(steps, options);
    await expect(ender.end()).rejects.toBeInstanceOf(SessionShutdownIncompleteError);
    expect(db.status).toBe("closing");
    down = false;
    await ender.end();
    expect(db.status).toBe("transcribing");
  });

  it("has left voice before it waits for a clip, an upload or the database", () => {
    const session = fakeSession();
    session.steps.finishActivations = () => new Promise<never>(() => {});
    session.steps.waitForRegistrations = () => new Promise<never>(() => {});
    void createSessionEnder(session.steps, options).end();
    expect(session.inVoice.value).toBe(false);
  });

  it("shares one attempt between concurrent callers", async () => {
    const session = fakeSession();
    const ender = createSessionEnder(session.steps, options);

    await Promise.all([ender.end(), ender.end()]);

    expect(session.calls.filter((c) => c === "stopListening")).toHaveLength(1);
    expect(session.calls.filter((c) => c === "finishShutdown")).toHaveLength(1);
  });

  it("leaves voice even if stopping the listeners throws", async () => {
    const session = fakeSession();
    session.steps.stopListening = () => {
      throw new Error("listener cleanup failed");
    };

    await expect(createSessionEnder(session.steps, options).end()).rejects.toThrow(
      "listener cleanup failed",
    );
    expect(session.inVoice.value).toBe(false);
  });

  it("reports the database failure even when removing clips also fails", async () => {
    const session = fakeSession({ finishFailures: Infinity });
    session.steps.removeSavedClips = async () => {
      throw new Error("EBUSY");
    };

    await expect(createSessionEnder(session.steps, options).end()).rejects.toBeInstanceOf(
      SessionShutdownIncompleteError,
    );
  });

  it("retries stopping the listeners after that step failed", async () => {
    const session = fakeSession();
    const stopListening = session.steps.stopListening;
    let fail = true;
    session.steps.stopListening = () => {
      if (fail) throw new Error("listener cleanup failed");
      stopListening();
    };
    const ender = createSessionEnder(session.steps, options);

    await expect(ender.end()).rejects.toThrow("listener cleanup failed");
    fail = false;
    await ender.end();

    expect(session.calls).toContain("stopListening");
    expect(session.calls).toContain("waitForRegistrations");
    expect(session.db.status).toBe("transcribing");
  });

  it("closes the session without waiting any longer for storage that hangs", async () => {
    const session = fakeSession();
    session.steps.waitForUploads = () => new Promise(() => {});
    const aborted: boolean[] = [];
    session.steps.saveLeftoverClips = async ({ signal }) => void aborted.push(signal.aborted);

    await createSessionEnder(session.steps, {
      ...options,
      saveLimits: { idleMs: 20, maxMs: 1000 },
    }).end();

    expect(aborted).toEqual([true]);
    expect(session.db.status).toBe("transcribing");
    expect(session.calls.at(-1)).toBe("removeSavedClips");
  });
});
