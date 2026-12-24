import {
  isDatabaseRefusing,
  isDatabaseUnreachable,
  isFromDatabase,
  isQueryCanceled,
  pingDatabase,
  releaseActiveJobs,
  renewJobClaims,
} from "@rainbot/db";
import type { ActiveJobs } from "./job-shutdown.ts";
import { formatDuration } from "./outage.ts";

// The database can be away for hours. No hold can be written down then, and
// pg-boss can't fetch, finish or fail a job either, so the jobs under way wait
// in this process:
//
// - What a model answered is saved once the database is back
//   (onceDatabaseAnswers), so it isn't asked, and paid, again.
// - Any other job that failed for want of the database goes back to its queue
//   then, without spending an attempt (runJob).
// - The database is asked every few seconds, so this worker notices at once
//   that it is back, and renews its claims before pg-boss's supervisor finds
//   their heartbeats lapsed. A job on its last attempt that the supervisor gave
//   up anyway, or whose worker died in the outage, is put back by its
//   dead-letter step (putBackLapsedJob in @rainbot/db).

const WATCH_MS = 5_000;
const RETRY_MS = 1_000;
// pg-boss renews a claim every 30 of its 60 seconds, and waits up to 30 for a
// connection that went silent. The watch has a connection of its own and gives
// up on it sooner, so it renews them too.
const RENEW_MS = 15_000;
// How often in a row the same work may lose its connection, or be canceled at
// its time limit, while the database answers otherwise. After that the work itself is what breaks it, such as a
// statement too big for the server's memory, and it spends attempts like any
// other failure. A database that refuses everyone doesn't count.
const MAX_BREAKS = 5;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let awaySince: number | null = null;
// When it last failed to answer, for errors that come up after it is back.
let lastAway = Number.NEGATIVE_INFINITY;
let checking: Promise<boolean> | null = null;
let activeJobs: Pick<ActiveJobs, "list"> | null = null;
let renewedAt = 0;
// Errors of work that broke its connection too often.
const spent = new WeakSet<object>();
// How often in a row each job was put back while the database answered.
const breaks = new Map<string, number>();

async function renewClaims(): Promise<void> {
  await renewJobClaims(activeJobs?.list() ?? []);
  renewedAt = Date.now();
}

// Whether the database answers now. When it is back, this worker's claims on
// its jobs are renewed before anything else is told.
function checkDatabase(): Promise<boolean> {
  checking ??= (async () => {
    try {
      await pingDatabase();
      if (awaySince !== null) {
        await renewClaims();
        console.log(
          `[worker] the database answers again after ${formatDuration(Date.now() - awaySince)}; ` +
            "the jobs that waited for it go on",
        );
        awaySince = null;
      }
      return true;
    } catch (error) {
      lastAway = Date.now();
      if (awaySince === null) {
        awaySince = lastAway;
        console.error(
          "[worker] the database doesn't answer; the jobs under way wait for it:",
          error,
        );
      }
      return false;
    } finally {
      checking = null;
    }
  })();
  return checking;
}

export async function databaseAnswers(): Promise<void> {
  while (!(await checkDatabase())) await pause(RETRY_MS);
}

// Watches the database for the jobs in `active` until the returned function
// is called.
export function watchDatabase(active: Pick<ActiveJobs, "list">): () => void {
  activeJobs = active;
  renewedAt = Date.now();
  let timer: NodeJS.Timeout;
  let stopped = false;
  const look = async () => {
    const answers = await checkDatabase();
    if (answers && Date.now() - renewedAt >= RENEW_MS) {
      try {
        await renewClaims();
      } catch (error) {
        console.error("[worker] could not renew the claims on the jobs under way:", error);
      }
    }
    if (stopped) return;
    timer = setTimeout(() => void look(), answers ? WATCH_MS : RETRY_MS);
    timer.unref();
  };
  void look();
  return () => {
    stopped = true;
    clearTimeout(timer);
    activeJobs = null;
  };
}

// Whether an error means that the database couldn't be reached. A refused
// connection looks the same from any server, so an error that doesn't say where
// it is from counts only when the database is, or was just now, away.
export async function isDatabaseAway(error: unknown): Promise<boolean> {
  if (!isDatabaseUnreachable(error) || spent.has(error as object)) return false;
  if (isFromDatabase(error)) return true;
  return !(await checkDatabase()) || Date.now() - lastAway < 2 * WATCH_MS;
}

// Does what needs the database, and nothing else, waiting for it as long as it
// takes. A query canceled at its time limit (limitQueries) is tried again too:
// most likely it waited for a lock, which a connection that died holds for a
// minute at most. `work` may have been done all the same, so it must be safe to
// repeat.
export async function onceDatabaseAnswers<T>(work: () => Promise<T>): Promise<T> {
  let broken = 0;
  while (true) {
    try {
      return await work();
    } catch (error) {
      // Whatever server it names, `work` only asks the database.
      if (spent.has(error as object)) throw error;
      if (!isDatabaseUnreachable(error) && !isQueryCanceled(error)) throw error;
      broken = (await checkDatabase()) && !isDatabaseRefusing(error) ? broken + 1 : 0;
      if (broken > MAX_BREAKS) {
        spent.add(error as object);
        throw error;
      }
      await pause(RETRY_MS * Math.max(1, broken));
      await databaseAnswers();
    }
  }
}

// Runs a job's handler. When it fails because the database is away, the job
// goes back to its queue, spending no attempt, once the database answers.
// A job fetched together with others is through only when they are, `batchOver`
// (JobBatch): until then its claim is renewed with theirs.
export async function runJob(
  active: ActiveJobs,
  name: string,
  job: { id: string; retryCount: number },
  handler: () => Promise<unknown>,
  batchOver?: Promise<void>,
): Promise<void> {
  const key = `${name}:${job.id}`;
  await active.run(name, job, async () => {
    try {
      await handler();
      breaks.delete(key);
      await batchOver;
      // pg-boss can only take the job as done while the database answers.
      await databaseAnswers();
    } catch (error) {
      const broken = (await isDatabaseAway(error)) ? await countBreak(key, error) : null;
      if (broken === null || broken > MAX_BREAKS) {
        breaks.delete(key);
        throw error;
      }
      await databaseAnswers();
      // An older connection may be refused still, so not at once again.
      if (isDatabaseRefusing(error)) await pause(RETRY_MS);
      await batchOver;
      // A shutdown may have handed it back already.
      if (active.released(name, job.id)) return;
      const held = [{ name, id: job.id, retryCount: job.retryCount }];
      // pg-boss takes this as done, which changes nothing: the job is no
      // longer active.
      if (await onceDatabaseAnswers(() => releaseActiveJobs(held))) {
        console.log(
          `[worker] put ${name} job ${job.id} back without spending an attempt: the database was away`,
        );
      }
    }
  });
}

async function countBreak(key: string, error: unknown): Promise<number> {
  const recently = Date.now() - lastAway < 2 * WATCH_MS;
  const counts = (await checkDatabase()) && !recently && !isDatabaseRefusing(error);
  const broken = counts ? (breaks.get(key) ?? 0) + 1 : 0;
  breaks.set(key, broken);
  return broken;
}

// Jobs fetched together are reported to pg-boss together, once the last of them
// is through. One put back before that could be fetched by another worker, and
// then be reported as done while that worker still has it. So it goes back only
// when none of the others is still running.
export class JobBatch {
  #running: number;
  readonly #over = Promise.withResolvers<void>();

  constructor(size: number) {
    this.#running = size;
  }

  get over(): Promise<void> {
    return this.#over.promise;
  }

  async run<T>(handler: () => Promise<T>): Promise<T> {
    try {
      return await handler();
    } finally {
      if (--this.#running === 0) this.#over.resolve();
    }
  }
}
