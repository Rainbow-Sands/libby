import { beforeEach, describe, expect, it, vi } from "vitest";

// No Postgres runs in tests, so pg-boss is replaced by a fake job table that
// keeps pg-boss's rules that matter here: an insert whose id already exists is
// skipped (ON CONFLICT DO NOTHING), finished jobs stay in the table, and a
// claim counts an attempt only when started_on is set.
type FakeJob = {
  name: string;
  id: string;
  data: { runId: string };
  state: "created" | "retry" | "active" | "completed" | "cancelled" | "failed";
  retryCount: number;
  startedOn: Date | null;
  policy?: "standard" | "stately";
  singletonKey?: string | null;
};

const fake = vi.hoisted(() => ({ jobs: [] as FakeJob[], sql: [] as string[] }));

const STATE_ORDER = ["created", "retry", "active", "completed", "cancelled", "failed"];

function executeSql(text: string, values: unknown[] = []) {
  fake.sql.push(text);
  if (text.includes("SELECT DISTINCT data->>'runId'")) {
    const [names, runIds] = values as [string[], string[]];
    const bound = /state < '(\w+)'/.exec(text)![1]!;
    const rows = fake.jobs
      .filter(
        (job) =>
          names.includes(job.name) &&
          STATE_ORDER.indexOf(job.state) < STATE_ORDER.indexOf(bound) &&
          runIds.includes(job.data.runId),
      )
      .map((job) => ({ runId: job.data.runId }));
    return Promise.resolve({ rows });
  }
  if (text.includes("UPDATE pgboss.job j")) {
    const targets = JSON.parse(values[0] as string) as {
      name: string;
      id: string;
      retry_count: number;
    }[];
    const rows: { id: string }[] = [];
    for (const job of fake.jobs) {
      const match = targets.some(
        (target) =>
          target.name === job.name &&
          target.id === job.id &&
          target.retry_count === job.retryCount &&
          job.state === "active",
      );
      if (!match) continue;
      const stately = job.policy === "stately";
      // pg-boss allows one stately job per key in each state up to active.
      if (
        stately &&
        fake.jobs.some(
          (other) =>
            other !== job &&
            other.name === job.name &&
            other.policy === "stately" &&
            other.state === "retry" &&
            (other.singletonKey ?? "") === (job.singletonKey ?? ""),
        )
      ) {
        if (!text.includes("s.state = 'retry'")) throw new Error("unique violation job_i3");
        continue;
      }
      job.state = stately ? "retry" : "created";
      job.startedOn = null;
      rows.push({ id: job.id });
    }
    return Promise.resolve({ rows });
  }
  throw new Error(`Unexpected SQL ${text}`);
}

function claim(id: string): FakeJob {
  const job = fake.jobs.find((candidate) => candidate.id === id)!;
  if (job.startedOn) job.retryCount++;
  job.startedOn = new Date();
  job.state = "active";
  return job;
}

vi.mock("pg-boss", () => ({
  fromDrizzle: () => ({ executeSql }),
  PgBoss: class {
    on() {}
    async start() {}
    async createQueue() {}
    async updateQueue() {}
    getDb() {
      return { executeSql };
    }
    async insert(name: string, jobs: { id: string; data: { runId: string } }[]) {
      for (const job of jobs) {
        if (fake.jobs.some((existing) => existing.id === job.id)) continue;
        fake.jobs.push({ name, ...job, state: "created", retryCount: 0, startedOn: null });
      }
    }
  },
}));

process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/libby";
const { JOB_QUEUES, enqueueMissingRunJobs, releaseActiveJobs, startJobQueue } =
  await import("./jobs.ts");
await startJobQueue({ worker: true });

const tx = {} as Parameters<typeof enqueueMissingRunJobs>[0];

beforeEach(() => {
  fake.jobs = [];
  fake.sql = [];
});

describe("enqueueMissingRunJobs", () => {
  it("queues a fresh job for a run whose job died with its id still in the table", async () => {
    // The dead-letter handler could not mark the run failed, so the run is
    // still summarizing while its only job (id = run id) is failed and kept.
    fake.jobs.push({
      name: JOB_QUEUES.advanceProcessingRun,
      id: "run-1",
      data: { runId: "run-1" },
      state: "failed",
      retryCount: 12,
      startedOn: new Date(),
    });

    expect(await enqueueMissingRunJobs(tx, ["run-1"])).toEqual(["run-1"]);

    const live = fake.jobs.filter((job) => job.data.runId === "run-1" && job.state === "created");
    expect(live).toHaveLength(1);
    expect(live[0]!.id).not.toBe("run-1");
    expect(live[0]!.name).toBe(JOB_QUEUES.advanceProcessingRun);
  });

  it("leaves runs that still have a queued, retrying or running job alone", async () => {
    for (const [runId, state] of [
      ["run-a", "created"],
      ["run-b", "retry"],
      ["run-c", "active"],
    ] as const) {
      fake.jobs.push({
        name: JOB_QUEUES.advanceProcessingRun,
        id: `waiting-${runId}`,
        data: { runId },
        state,
        retryCount: 0,
        startedOn: null,
      });
    }

    expect(await enqueueMissingRunJobs(tx, ["run-a", "run-b", "run-c"])).toEqual([]);
    expect(fake.jobs).toHaveLength(3);
  });

  it("leaves a run whose job is waiting in the dead-letter queue to that handler", async () => {
    fake.jobs.push({
      name: JOB_QUEUES.advanceProcessingRunDead,
      id: "dead-1",
      data: { runId: "run-1" },
      state: "created",
      retryCount: 0,
      startedOn: null,
    });

    expect(await enqueueMissingRunJobs(tx, ["run-1"])).toEqual([]);
  });

  it("does nothing for no runs", async () => {
    expect(await enqueueMissingRunJobs(tx, [])).toEqual([]);
    expect(fake.sql).toEqual([]);
  });
});

describe("releaseActiveJobs", () => {
  it("hands a running job back so its next claim is the same attempt", async () => {
    fake.jobs.push({
      name: JOB_QUEUES.advanceProcessingRun,
      id: "job-1",
      data: { runId: "run-1" },
      state: "created",
      retryCount: 0,
      startedOn: null,
    });
    const held = claim("job-1");
    expect(held.retryCount).toBe(0);

    expect(
      await releaseActiveJobs([
        { name: JOB_QUEUES.advanceProcessingRun, id: "job-1", retryCount: 0 },
      ]),
    ).toBe(1);
    expect(held.state).toBe("created");
    expect(claim("job-1").retryCount).toBe(0);
    expect(fake.sql.at(-1)).toContain("start_after = pgboss.job_now()");
  });

  it("takes a stately job back as retry, since a queued job for its campaign may hold created", async () => {
    fake.jobs.push(
      {
        name: "update-campaign-world",
        id: "queued",
        data: { runId: "" },
        state: "created",
        retryCount: 0,
        startedOn: null,
        policy: "stately",
        singletonKey: "campaign-1",
      },
      {
        name: "update-campaign-world",
        id: "running",
        data: { runId: "" },
        state: "active",
        retryCount: 1,
        startedOn: new Date(),
        policy: "stately",
        singletonKey: "campaign-1",
      },
    );

    expect(
      await releaseActiveJobs([{ name: "update-campaign-world", id: "running", retryCount: 1 }]),
    ).toBe(1);
    expect(fake.jobs[1]!.state).toBe("retry");
    expect(fake.jobs[1]!.startedOn).toBeNull();
  });

  it("skips a stately job that has a retry sibling without blocking the others", async () => {
    fake.jobs.push(
      {
        name: "update-campaign-world",
        id: "retrying",
        data: { runId: "" },
        state: "retry",
        retryCount: 0,
        startedOn: new Date(),
        policy: "stately",
        singletonKey: "campaign-1",
      },
      {
        name: "update-campaign-world",
        id: "running",
        data: { runId: "" },
        state: "active",
        retryCount: 0,
        startedOn: new Date(),
        policy: "stately",
        singletonKey: "campaign-1",
      },
      {
        name: JOB_QUEUES.advanceProcessingRun,
        id: "run-job",
        data: { runId: "run-1" },
        state: "active",
        retryCount: 2,
        startedOn: new Date(),
      },
    );

    expect(
      await releaseActiveJobs([
        { name: "update-campaign-world", id: "running", retryCount: 0 },
        { name: JOB_QUEUES.advanceProcessingRun, id: "run-job", retryCount: 2 },
      ]),
    ).toBe(1);
    expect(fake.jobs[1]!.state).toBe("active");
    expect(fake.jobs[2]!.state).toBe("created");
  });

  it("leaves a job alone once another worker holds a later attempt", async () => {
    fake.jobs.push({
      name: JOB_QUEUES.advanceProcessingRun,
      id: "job-1",
      data: { runId: "run-1" },
      state: "active",
      retryCount: 3,
      startedOn: new Date(),
    });

    expect(
      await releaseActiveJobs([
        { name: JOB_QUEUES.advanceProcessingRun, id: "job-1", retryCount: 2 },
      ]),
    ).toBe(0);
    expect(fake.jobs[0]!.state).toBe("active");
  });
});
