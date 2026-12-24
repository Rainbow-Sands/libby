import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Jobs under way while the database is away, against a stand-in for it. The
// queue's side is in packages/db's database-outage.db.test.ts.

const db = vi.hoisted(() => ({
  pingDatabase: vi.fn(),
  renewJobClaims: vi.fn(),
  releaseActiveJobs: vi.fn(),
}));
vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  ...db,
}));

const HOUR = 60 * 60 * 1000;
const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
const failedQuery = () => {
  const cause = Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" });
  return new Error("Failed query: select 1", { cause });
};
const canceled = () => {
  const cause = Object.assign(new Error("canceling statement"), { code: "57014" });
  return new Error("Failed query: update", { cause });
};

const readOnly = () => {
  const cause = Object.assign(new Error("cannot execute UPDATE in a read-only transaction"), {
    code: "25006",
  });
  return new Error("Failed query: update", { cause });
};

let away: boolean;
let outage: typeof import("./database-outage.ts");
let jobs: InstanceType<typeof import("./job-shutdown.ts").ActiveJobs>;
let stopWatching: () => void;
const job = { id: "job-1", retryCount: 11 };

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  away = false;
  db.pingDatabase.mockReset().mockImplementation(async () => {
    if (away) throw refused();
  });
  db.renewJobClaims.mockReset().mockResolvedValue(undefined);
  db.releaseActiveJobs.mockReset().mockImplementation(async () => {
    if (away) throw refused();
    return 1;
  });
  outage = await import("./database-outage.ts");
  jobs = new (await import("./job-shutdown.ts")).ActiveJobs();
  stopWatching = outage.watchDatabase(jobs);
});
afterEach(() => {
  stopWatching();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settled = (work: Promise<unknown>) => {
  const state = { done: false };
  const end = () => void (state.done = true);
  work.then(end, end);
  return state;
};

describe("a job whose handler can't reach the database", () => {
  it("waits twelve hours, then goes back without spending an attempt", async () => {
    away = true;
    const running = outage.runJob(jobs, "queue", job, () => Promise.reject(failedQuery()));
    const state = settled(running);
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(state.done).toBe(false);
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();

    away = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(running).resolves.toBeUndefined();
    expect(db.releaseActiveJobs.mock.calls).toEqual([
      [[{ name: "queue", id: "job-1", retryCount: 11 }]],
    ]);
    // Its claim was renewed first, before pg-boss could find it lapsed.
    expect(db.renewJobClaims.mock.calls).toEqual([
      [[{ name: "queue", id: "job-1", retryCount: 11 }]],
    ]);
    expect(db.renewJobClaims.mock.invocationCallOrder[0]).toBeLessThan(
      db.releaseActiveJobs.mock.invocationCallOrder[0]!,
    );
  });

  it("goes back too when the database was only gone for a moment", async () => {
    await outage.runJob(jobs, "queue", job, () => Promise.reject(failedQuery()));
    expect(db.releaseActiveJobs).toHaveBeenCalledOnce();
  });

  it("is left alone when a shutdown handed it back meanwhile", async () => {
    away = true;
    const running = outage.runJob(jobs, "queue", job, () => Promise.reject(failedQuery()));
    await vi.advanceTimersByTimeAsync(5_000);
    jobs.markReleased(jobs.list());
    away = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await running;
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();
  });
});

describe("a job that finished while the database was away", () => {
  it("is held until pg-boss can take it as done", async () => {
    away = true;
    const running = outage.runJob(jobs, "queue", job, async () => undefined);
    const state = settled(running);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(state.done).toBe(false);
    away = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await running;
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();
  });
});

describe("a job that failed for another reason", () => {
  it("spends its attempt", async () => {
    const failure = new Error("the model answered 500");
    await expect(outage.runJob(jobs, "queue", job, () => Promise.reject(failure))).rejects.toBe(
      failure,
    );
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();
  });

  // The same code as a database that refuses connections, but the database
  // answers: without telling them apart, a Discord or model server that is
  // down would have its job try forever.
  it("spends its attempt when another server refused the connection", async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    const failure = new TypeError("fetch failed", { cause: refused() });
    await expect(outage.runJob(jobs, "queue", job, () => Promise.reject(failure))).rejects.toBe(
      failure,
    );
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();
  });

  it("doesn't, for such an error right after an outage", async () => {
    away = true;
    await vi.advanceTimersByTimeAsync(10_000);
    away = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await outage.runJob(jobs, "queue", job, () => Promise.reject(refused()));
    expect(db.releaseActiveJobs).toHaveBeenCalledOnce();
  });
});

describe("onceDatabaseAnswers", () => {
  it("saves an answer once the database is back, trying as long as it takes", async () => {
    away = true;
    const store = vi.fn(async () => {
      if (away) throw failedQuery();
      return "stored";
    });
    const saved = outage.onceDatabaseAnswers(store);
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    away = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await saved).toBe("stored");
    // It waits for the database instead of trying over and over.
    expect(store.mock.calls.length).toBeLessThan(5);
  });

  it("throws what the database answers", async () => {
    const violation = new Error("duplicate key");
    await expect(outage.onceDatabaseAnswers(() => Promise.reject(violation))).rejects.toBe(
      violation,
    );
  });
});

describe("work that breaks its own connection while the database answers", () => {
  it("is thrown to the job after a few tries, and spends its attempt", async () => {
    const store = vi.fn(() => Promise.reject(failedQuery()));
    const running = outage.runJob(jobs, "queue", job, () => outage.onceDatabaseAnswers(store));
    const failed = expect(running).rejects.toThrow("Failed query");
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
    expect(store).toHaveBeenCalledTimes(6);
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();
  });

  it("isn't put back for ever either when nothing tries it again", async () => {
    const run = () => outage.runJob(jobs, "queue", job, () => Promise.reject(failedQuery()));
    for (let time = 0; time < 5; time++) await run();
    expect(db.releaseActiveJobs).toHaveBeenCalledTimes(5);
    await expect(run()).rejects.toThrow("Failed query");
    expect(db.releaseActiveJobs).toHaveBeenCalledTimes(5);
  });

  it("goes on through a short outage nobody else noticed, whatever server the error names", async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    const store = vi.fn(async () => "stored").mockRejectedValueOnce(refused());
    const saved = outage.onceDatabaseAnswers(store);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await saved).toBe("stored");
  });
});

// New connections work again, while an old one still leads to a server that is
// read only.
describe("work that a connection still refuses while the database answers", () => {
  it("keeps the answer until it can be stored", async () => {
    let refusing = true;
    const store = vi.fn(async () => {
      if (refusing) throw readOnly();
      return "stored";
    });
    const saved = outage.onceDatabaseAnswers(store);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    refusing = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await saved).toBe("stored");
  });

  it("goes back uncounted however often, but not over and over at once", async () => {
    for (let time = 0; time < 20; time++) {
      const running = outage.runJob(jobs, "queue", job, () => Promise.reject(readOnly()));
      const state = settled(running);
      await vi.advanceTimersByTimeAsync(900);
      expect(state.done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await running;
    }
    expect(db.releaseActiveJobs).toHaveBeenCalledTimes(20);
  });
});

describe("work whose query is canceled at its time limit", () => {
  it("is done again, as what held the lock lets go of it", async () => {
    const store = vi
      .fn(async () => "stored")
      .mockRejectedValueOnce(canceled())
      .mockRejectedValueOnce(canceled());
    const saved = outage.onceDatabaseAnswers(store);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await saved).toBe("stored");
    expect(store).toHaveBeenCalledTimes(3);
  });

  it("fails after six tries, and spends its attempt", async () => {
    const store = vi.fn(() => Promise.reject(canceled()));
    const running = outage.runJob(jobs, "queue", job, () => outage.onceDatabaseAnswers(store));
    const failed = expect(running).rejects.toThrow("Failed query");
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
    expect(store).toHaveBeenCalledTimes(6);
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();
  });
});

describe("jobs fetched together", () => {
  it("go back only once none of them is still running", async () => {
    const batch = new outage.JobBatch(2);
    const slow = Promise.withResolvers<void>();
    const failing = outage.runJob(
      jobs,
      "queue",
      job,
      () => batch.run(() => Promise.reject(failedQuery())),
      batch.over,
    );
    const other = outage.runJob(
      jobs,
      "queue",
      { id: "job-2", retryCount: 0 },
      () => batch.run(() => slow.promise),
      batch.over,
    );
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();
    slow.resolve();
    await Promise.all([failing, other]);
    expect(db.releaseActiveJobs).toHaveBeenCalledOnce();
  });
});

describe("a job that finished before the others it was fetched with", () => {
  it("has its claim renewed too, as pg-boss doesn't know yet that it is done", async () => {
    const batch = new outage.JobBatch(2);
    const slow = Promise.withResolvers<void>();
    const run = (id: string, handler: () => Promise<void>) =>
      outage.runJob(jobs, "queue", { id, retryCount: 0 }, () => batch.run(handler), batch.over);
    const both = Promise.all([run("done", async () => undefined), run("slow", () => slow.promise)]);
    await vi.advanceTimersByTimeAsync(10_000);
    away = true;
    await vi.advanceTimersByTimeAsync(HOUR);
    away = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(db.renewJobClaims).toHaveBeenCalledExactlyOnceWith([
      { name: "queue", id: "done", retryCount: 0 },
      { name: "queue", id: "slow", retryCount: 0 },
    ]);
    slow.resolve();
    await both;
  });
});

describe("the watch", () => {
  it("renews the claims every 15 seconds, also when pg-boss can't", async () => {
    const work = Promise.withResolvers<void>();
    const running = outage.runJob(jobs, "queue", job, () => work.promise);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(db.renewJobClaims).not.toHaveBeenCalled();
    db.renewJobClaims.mockRejectedValueOnce(canceled());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(db.renewJobClaims).toHaveBeenCalledExactlyOnceWith([
      { name: "queue", id: "job-1", retryCount: 11 },
    ]);
    // One that failed is tried again at the next look.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(db.renewJobClaims).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(db.renewJobClaims).toHaveBeenCalledTimes(6);
    work.resolve();
    await running;
  });

  it("renews the claims of jobs that never noticed the outage", async () => {
    // Waiting for a model the whole time.
    const running = outage.runJob(
      jobs,
      "queue",
      job,
      () => new Promise((resolve) => setTimeout(resolve, 2 * HOUR)),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    away = true;
    await vi.advanceTimersByTimeAsync(5_000);
    db.renewJobClaims.mockClear();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(db.renewJobClaims).not.toHaveBeenCalled();
    away = false;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(db.renewJobClaims.mock.calls).toEqual([
      [[{ name: "queue", id: "job-1", retryCount: 11 }]],
    ]);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await running;
    // Said once when it began and once when it ended.
    expect(vi.mocked(console.error)).toHaveBeenCalledOnce();
    expect(vi.mocked(console.log)).toHaveBeenCalledOnce();
  });

  it("counts the database as away while the claims can't be renewed", async () => {
    away = true;
    await vi.advanceTimersByTimeAsync(10_000);
    db.renewJobClaims.mockRejectedValueOnce(refused());
    away = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(db.renewJobClaims).toHaveBeenCalledTimes(2);
  });
});
