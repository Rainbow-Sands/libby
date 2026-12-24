import { randomUUID } from "node:crypto";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { PgBoss, fromDrizzle, type DrizzleTransactionLike, type Queue } from "pg-boss";
import { AI_JOB_EXPIRY_SECONDS } from "./ai-timeouts.ts";
import { CONNECTION_LIFE_SECONDS, connectionSettings, getQueryLimits } from "./client.ts";
import { READ_ONLY_QUERY, readOnlyError } from "./connection-errors.ts";
import { pgConnectionString } from "./connection.ts";
import { errorFromFields, queueOf } from "./stored-error.ts";

export const JOB_QUEUES = {
  transcribeSegment: "transcribe-segment",
  transcribeSegmentDead: "transcribe-segment-dead",
  advanceProcessingRun: "advance-processing-run",
  advanceProcessingRunDead: "advance-processing-run-dead",
  backfillCampaignRecaps: "backfill-campaign-recaps",
  backfillCampaignRecapsDead: "backfill-campaign-recaps-dead",
  updateCampaignWorld: "update-campaign-world",
  updateCampaignWorldDead: "update-campaign-world-dead",
  linkCampaignRecaps: "link-campaign-recaps",
  linkCampaignRecapsDead: "link-campaign-recaps-dead",
  detectSpeakers: "detect-speakers",
  detectSpeakersDead: "detect-speakers-dead",
  splitTrack: "split-track",
  splitTrackDead: "split-track-dead",
} as const;

export interface DetectSpeakersJob {
  sessionId: string;
  runId: string;
  // How many times in a row this work was held for a slow provider (see the
  // worker's outage.ts, slowHold). Absent when it was not.
  slowHolds?: number;
}

// One uploaded per-player track to cut into speech clips.
export interface SplitTrackJob {
  sessionId: string;
  runId: string;
  segmentId: string;
}

export interface TranscribeSegmentJob {
  jobId: string;
  sessionId: string;
  runId: string;
  segmentId: string;
  // How many times in a row this work was held for a slow provider (see the
  // worker's outage.ts, slowHold). Absent when it was not.
  slowHolds?: number;
}

export interface AdvanceProcessingRunJob {
  runId: string;
  // Set on the one job per run that posts the recap link, so it gets its own
  // retries and its dead letter marks only the notification failed.
  notice?: "ready";
  // How many times in a row this work was held for a slow provider (see the
  // worker's outage.ts, slowHold). Absent when it was not.
  slowHolds?: number;
}

export interface BackfillCampaignRecapsJob {
  campaignId: string;
}

export interface UpdateCampaignWorldJob {
  campaignId: string;
  // How many times in a row this work was held for a slow provider (see the
  // worker's outage.ts, slowHold). Absent when it was not.
  slowHolds?: number;
}

export interface LinkCampaignRecapsJob {
  campaignId: string;
  // How many times in a row this work was held for a slow provider (see the
  // worker's outage.ts, slowHold). Absent when it was not.
  slowHolds?: number;
}

interface StartJobQueueOptions {
  worker?: boolean;
}

function retryLimit(name: string, fallbackAttempts: number): number {
  const value = process.env[name];
  if (!value) return fallbackAttempts - 1;
  const attempts = Number(value);
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return attempts - 1;
}

// pg-boss waits retryDelay * 2^n to twice that before retry n (counting from
// zero), capped at retryDelayMax. Both queues back off to five minutes between
// retries so a provider outage or a cold model reload has about half an hour
// to clear before the work fails. Work that only an AI settings change can
// unblock (no model, a model that cannot transcribe) waits instead of retrying;
// see the worker's AGENTS.md.

// The transcription server may unload its model when idle, and reloading it can
// take minutes. Twelve attempts span 30 to 35 minutes, so a longer outage fails
// the clip only after the server has had time to come back.
export const TRANSCRIPTION_QUEUE_OPTIONS = {
  retryLimit: retryLimit("TRANSCRIPTION_MAX_ATTEMPTS", 12),
  retryDelay: 5,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: AI_JOB_EXPIRY_SECONDS,
  heartbeatSeconds: 60,
  deadLetter: JOB_QUEUES.transcribeSegmentDead,
  notify: true,
} as const satisfies QueueDefinition;

// A run's retries restart its current stage, never earlier ones. Thirteen
// attempts span 35 to 40 minutes, so a language model outage of that long
// leaves the run where it was instead of failing it.
export const PROCESSING_QUEUE_OPTIONS = {
  retryLimit: retryLimit("PROCESSING_MAX_ATTEMPTS", 13),
  retryDelay: 5,
  retryBackoff: true,
  retryDelayMax: 300,
  expireInSeconds: AI_JOB_EXPIRY_SECONDS,
  heartbeatSeconds: 60,
  deadLetter: JOB_QUEUES.advanceProcessingRunDead,
  notify: true,
} as const satisfies QueueDefinition;

// One backfill job per campaign at a time: it re-enqueues itself until every
// session has a sectioned recap, so "stately" (one queued plus one active per
// campaign key) stops a second kick-off from running two chains in parallel.
const BACKFILL_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 15 * 60,
  deadLetter: JOB_QUEUES.backfillCampaignRecapsDead,
} as const satisfies QueueDefinition;

// World updates for a campaign must run one session at a time, oldest first,
// so the queue is "stately" per campaign like the recap backfill. Each job
// applies one session and re-enqueues itself while sessions remain. Its one
// model call can take as long as AI_REQUEST_TIMEOUT_SECONDS to start
// answering, so it expires as late as the processing queues; a worker that
// dies mid-call is noticed by its missed heartbeats instead.
const WORLD_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: AI_JOB_EXPIRY_SECONDS,
  heartbeatSeconds: 60,
  deadLetter: JOB_QUEUES.updateCampaignWorldDead,
} as const satisfies QueueDefinition;

// Recap linking also runs one session at a time per campaign, re-enqueueing
// itself while recaps remain unlinked. Like world updates, it waits on one
// long model call.
const LINK_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: AI_JOB_EXPIRY_SECONDS,
  heartbeatSeconds: 60,
  deadLetter: JOB_QUEUES.linkCampaignRecapsDead,
} as const satisfies QueueDefinition;

// Speaker detection reads a whole room recording, which can take a long time
// on a long session, so it gets few attempts and pg-boss's longest expiry,
// which AI_DIARIZATION_TIMEOUT_SECONDS is bounded to fit in.
const DETECT_SPEAKERS_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: AI_JOB_EXPIRY_SECONDS,
  heartbeatSeconds: 60,
  deadLetter: JOB_QUEUES.detectSpeakersDead,
  notify: true,
} as const satisfies QueueDefinition;

// Splitting a track reads the whole file with ffmpeg, which takes a while on
// a long session. A track ffmpeg read to the end and refused is a gap at
// once; any other failure (ffmpeg killed or out of disk, storage, the
// database) retries, and one that persists fails the run from the dead
// letter queue (exhaustTrackSplit), like speaker detection.
export const SPLIT_TRACK_RETRIES = 3;
const SPLIT_TRACK_QUEUE_OPTIONS = {
  retryLimit: SPLIT_TRACK_RETRIES,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 6 * 60 * 60,
  heartbeatSeconds: 60,
  deadLetter: JOB_QUEUES.splitTrackDead,
  notify: true,
} as const satisfies QueueDefinition;

type QueueDefinition = Omit<Queue, "name" | "policy" | "partition">;

let boss: PgBoss | null = null;
let starting: Promise<PgBoss> | null = null;
let workerMode = false;

async function ensureQueue(
  instance: PgBoss,
  name: string,
  options: QueueDefinition = {},
  update = false,
  policy: Queue["policy"] = "standard",
): Promise<void> {
  await instance.createQueue(name, { policy, ...options });
  if (update && Object.keys(options).length > 0) await instance.updateQueue(name, options);
}

async function ensureQueues(instance: PgBoss): Promise<void> {
  await ensureQueue(instance, JOB_QUEUES.transcribeSegmentDead);
  await ensureQueue(instance, JOB_QUEUES.advanceProcessingRunDead);
  await ensureQueue(instance, JOB_QUEUES.detectSpeakersDead);
  await ensureQueue(instance, JOB_QUEUES.detectSpeakers, DETECT_SPEAKERS_QUEUE_OPTIONS, workerMode);
  await ensureQueue(instance, JOB_QUEUES.splitTrackDead);
  await ensureQueue(instance, JOB_QUEUES.splitTrack, SPLIT_TRACK_QUEUE_OPTIONS, workerMode);
  await ensureQueue(
    instance,
    JOB_QUEUES.transcribeSegment,
    TRANSCRIPTION_QUEUE_OPTIONS,
    workerMode,
  );
  await ensureQueue(
    instance,
    JOB_QUEUES.advanceProcessingRun,
    PROCESSING_QUEUE_OPTIONS,
    workerMode,
  );
  await ensureQueue(instance, JOB_QUEUES.backfillCampaignRecapsDead);
  await ensureQueue(instance, JOB_QUEUES.updateCampaignWorldDead);
  await ensureQueue(instance, JOB_QUEUES.linkCampaignRecapsDead);
  await ensureQueue(
    instance,
    JOB_QUEUES.backfillCampaignRecaps,
    BACKFILL_QUEUE_OPTIONS,
    workerMode,
    "stately",
  );
  await ensureQueue(
    instance,
    JOB_QUEUES.updateCampaignWorld,
    WORLD_QUEUE_OPTIONS,
    workerMode,
    "stately",
  );
  await ensureQueue(
    instance,
    JOB_QUEUES.linkCampaignRecaps,
    LINK_QUEUE_OPTIONS,
    workerMode,
    "stately",
  );
}

interface PgClient {
  query(
    text: string,
    done: (error: Error | null, result?: { rows: { read_only: boolean }[] }) => void,
  ): void;
}

function refuseReadOnly(client: PgClient, done: (error?: Error) => void): void {
  client.query(READ_ONLY_QUERY, (error, result) =>
    done(error ?? (result?.rows[0]?.read_only ? readOnlyError() : undefined)),
  );
}

export function startJobQueue(options: StartJobQueueOptions = {}): Promise<PgBoss> {
  if (starting) {
    if (options.worker && !workerMode) {
      throw new Error("The pg-boss client was already started without worker supervision");
    }
    return starting;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Missing required environment variable: DATABASE_URL");

  workerMode = options.worker ?? false;
  // Retention is pg-boss's default: a finished job is deleted seven days after
  // it completed (deleteAfterSeconds), and one never started is dropped after
  // fourteen (retentionSeconds), by the supervision only the worker runs. The
  // queues rely on keeping finished rows for days: resending a job under the
  // id it already had is skipped (see enqueueMissingRunJobs). Queries over the
  // job table must look it up once per query (liveRunJobSql), not per row.
  // That lookup is still a full scan of the job table, linear in the jobs
  // kept (about 190 ms at 2 million), and the admin badge runs it on every
  // admin page: raise deleteAfterSeconds only with that in mind.
  // pg-boss hands its options to pg's pool, which knows query_timeout. Queued
  // jobs go through the caller's transaction, but sending the first one of a
  // queue reads that queue on the pool, while the caller holds its locks.
  const limits = getQueryLimits();
  const poolLimits = limits && {
    query_timeout: limits.querySeconds * 1000,
    connectionTimeoutMillis: limits.connectSeconds * 1000,
    idleTimeoutMillis: limits.idleSeconds * 1000,
  };
  const poolLife = {
    maxLifetimeSeconds: CONNECTION_LIFE_SECONDS,
    // pg's pool asks this of each new connection. On one that is read only the
    // worker couldn't report a finished job, which would then count as lapsed.
    ...(workerMode && { verify: refuseReadOnly }),
  };
  boss = new PgBoss({
    ...poolLimits,
    ...poolLife,
    ...connectionSettings(),
    connectionString: pgConnectionString(connectionString),
    migrate: false,
    schedule: false,
    supervise: workerMode,
    useListenNotify: workerMode,
    max: workerMode ? 10 : 2,
  });
  boss.on("error", (error) => {
    const queue = queueOf(error, Object.values(JOB_QUEUES));
    console.error(queue ? `[pg-boss] ${queue}:` : "[pg-boss]", errorFromFields(error));
  });
  boss.on("warning", (warning) => console.warn("[pg-boss]", warning));

  starting = (async () => {
    await boss?.start();
    if (!boss) throw new Error("The pg-boss client stopped while it was starting");
    await ensureQueues(boss);
    return boss;
  })().catch((error) => {
    boss = null;
    starting = null;
    workerMode = false;
    throw error;
  });

  return starting;
}

// graceful waits up to 30 seconds for handlers still running and then fails
// them, which spends an attempt. The worker releases its jobs first (see
// releaseActiveJobs) and stops without waiting.
export async function stopJobQueue(options: { graceful?: boolean } = {}): Promise<void> {
  if (!starting) return;
  const instance = await starting;
  await instance.stop({ graceful: options.graceful ?? true });
  boss = null;
  starting = null;
  workerMode = false;
}

export async function enqueueJob(
  tx: DrizzleTransactionLike,
  name: typeof JOB_QUEUES.transcribeSegment,
  data: TranscribeSegmentJob,
  id: string,
  startAfterSeconds?: number,
): Promise<void>;
export async function enqueueJob(
  tx: DrizzleTransactionLike,
  name: typeof JOB_QUEUES.advanceProcessingRun,
  data: AdvanceProcessingRunJob,
  id: string,
  startAfterSeconds?: number,
): Promise<void>;
export async function enqueueJob(
  tx: DrizzleTransactionLike,
  name: typeof JOB_QUEUES.detectSpeakers,
  data: DetectSpeakersJob,
  id: string,
  startAfterSeconds?: number,
): Promise<void>;
export async function enqueueJob(
  tx: DrizzleTransactionLike,
  name: typeof JOB_QUEUES.splitTrack,
  data: SplitTrackJob,
  id: string,
  startAfterSeconds?: number,
): Promise<void>;
export async function enqueueJob(
  tx: DrizzleTransactionLike,
  name: string,
  data: object,
  id: string,
  startAfterSeconds = 0,
): Promise<void> {
  const instance = await startJobQueue();
  const jobId = await instance.send(name, data, {
    id,
    db: fromDrizzle(tx, sql),
    ...(startAfterSeconds > 0 ? { startAfter: startAfterSeconds } : {}),
  });
  if (jobId !== null && jobId !== id) {
    throw new Error(`pg-boss returned unexpected job id ${jobId} for ${id}`);
  }
}

// Ends a running job in the caller's transaction, for one that another job takes
// over: neither is lost or runs twice, wherever the worker dies. False when the
// attempt isn't this worker's any more, so the queue has the job already.
export async function endJobAttempt(
  tx: DrizzleTransactionLike,
  name: string,
  attempt: { id: string; retryCount: number },
): Promise<boolean> {
  const instance = await startJobQueue();
  const db = fromDrizzle(tx, sql);
  const held = await db.executeSql(
    `SELECT 1 FROM ${PG_BOSS_SCHEMA}.job
     WHERE name = $1 AND id = $2::uuid AND retry_count = $3 AND state = 'active'
     FOR UPDATE`,
    [name, attempt.id, attempt.retryCount],
  );
  if (held.rows.length === 0) return false;
  await instance.complete(name, attempt, null, { db });
  return true;
}

// A job is still alive while it waits to start or retry, or while it runs and
// its worker keeps beating. An active job whose heartbeat has lapsed belongs to
// a worker that died: pg-boss fails it once a supervising worker runs.
export function isLiveJob(
  job: {
    state: string;
    heartbeatOn: Date | null;
    heartbeatSeconds: number | null;
    startedOn: Date | null;
  },
  now: Date,
): boolean {
  if (job.state === "created" || job.state === "retry") return true;
  if (job.state !== "active") return false;
  const beat = job.heartbeatOn ?? job.startedOn;
  if (!beat || !job.heartbeatSeconds) return true;
  return now.getTime() - new Date(beat).getTime() < 2 * job.heartbeatSeconds * 1000;
}

export interface RunJobs {
  // Ids of every job pg-boss still keeps for the run, finished or not.
  ids: Set<string>;
  // How many of them are still queued, retrying or running.
  live: number;
}

// The queues that work a run past speaker detection: its advance and clip
// jobs, and the splitting of per-player tracks into clips.
export const RUN_JOB_QUEUES = [
  JOB_QUEUES.advanceProcessingRun,
  JOB_QUEUES.advanceProcessingRunDead,
  JOB_QUEUES.transcribeSegment,
  JOB_QUEUES.transcribeSegmentDead,
  JOB_QUEUES.splitTrack,
  JOB_QUEUES.splitTrackDead,
] as const;

// The queues that work a room recording's speaker detection.
export const SPEAKER_DETECTION_QUEUES = [
  JOB_QUEUES.detectSpeakers,
  JOB_QUEUES.detectSpeakersDead,
] as const;

// The run's jobs in `queues` (its advance and clip jobs unless told otherwise),
// read inside the caller's transaction. Jobs waiting in a dead-letter queue
// count too: their handler is about to mark the run or clip failed, so
// starting it again would race it.
export async function findRunJobs(
  tx: DrizzleTransactionLike,
  runId: string,
  queues: readonly string[] = RUN_JOB_QUEUES,
): Promise<RunJobs> {
  const instance = await startJobQueue();
  const db = fromDrizzle(tx, sql);
  const jobs = (
    await Promise.all(queues.map((name) => instance.findJobs(name, { data: { runId }, db })))
  ).flat();
  const now = new Date();
  return {
    ids: new Set(jobs.map((job) => job.id)),
    live: jobs.filter((job) => isLiveJob(job, now)).length,
  };
}

// The queue that works a campaign's world chain, one session at a time.
export const WORLD_JOB_QUEUES = [JOB_QUEUES.updateCampaignWorld] as const;

// The queues whose live job keeps a campaign's world chain going: its world
// job, or its recap backfill, which queues the world job when it reaches a
// session the world must apply first and again when it finishes (the world
// waits for sessions from before ledgers until the backfill rewrites them).
const WORLD_CHAIN_QUEUES = [...WORLD_JOB_QUEUES, JOB_QUEUES.backfillCampaignRecaps] as const;

// The jobs keeping the campaign's world chain going (WORLD_CHAIN_QUEUES),
// read inside the caller's transaction, by the same rule as findRunJobs.
export async function findWorldJobs(
  tx: DrizzleTransactionLike,
  campaignId: string,
): Promise<RunJobs> {
  const instance = await startJobQueue();
  const db = fromDrizzle(tx, sql);
  const jobs = (
    await Promise.all(
      WORLD_CHAIN_QUEUES.map((name) => instance.findJobs(name, { data: { campaignId }, db })),
    )
  ).flat();
  const now = new Date();
  return {
    ids: new Set(jobs.map((job) => job.id)),
    live: jobs.filter((job) => isLiveJob(job, now)).length,
  };
}

// Whether pg-boss has a live job in `queues` for the run `runId` names, by
// the same rule as isLiveJob, as SQL for the failures page's query. Jobs
// waiting in a dead-letter queue count, as in findRunJobs.
//
// Speaker detection writes nothing to its run while it works, and one attempt
// may wait hours on the diarization server, so only the job's heartbeat tells
// a long recording from a lost one. A job queued behind another recording
// (one detection runs at a time) is live too. A held run always keeps a
// delayed job to wake it, so a held run with none has lost it.
export function liveRunJobSql(runId: SQLWrapper, queues: readonly string[] = RUN_JOB_QUEUES): SQL {
  return liveJobSql("runId", runId, queues);
}

// Whether pg-boss has a live job keeping the world chain of the campaign
// `campaignId` names going (WORLD_CHAIN_QUEUES), by the same rule as
// liveRunJobSql. A campaign's world chain is one job at a time (a stately
// queue keyed by campaign), so a pending world update, held or retrying,
// always has a queued or running world job to wake it while the chain is
// alive, and a live recap backfill queues one. A job in their dead-letter
// queues doesn't count: it is put back at once, or gave up.
export function liveWorldJobSql(campaignId: SQLWrapper): SQL {
  return liveJobSql("campaignId", campaignId, WORLD_CHAIN_QUEUES);
}

// `value` is tested against the set of runs (or campaigns) with a live job,
// and that set is an uncorrelated subquery: Postgres reads the job table once
// per query (hashing or keeping the result), however many runs the outer
// query checks. pg-boss keeps finished jobs for days (see startJobQueue), so
// a lookup per run, which Postgres chose for the old correlated EXISTS on a
// large install, read them all again for each run and took the admin badge
// to seconds. Jobs without the field are left out, so the IN is never null.
function liveJobSql(
  field: "runId" | "campaignId",
  value: SQLWrapper,
  queues: readonly string[],
): SQL {
  const key = sql.raw(`'${field}'`);
  return sql`(${value})::text in (
    select j.data->>${key} from ${sql.raw(PG_BOSS_SCHEMA)}.job j
    where j.name in (${sql.join(
      queues.map((name) => sql`${name}`),
      sql`, `,
    )})
      and ${liveJobRowSql()}
      and j.data->>${key} is not null
  )`;
}

// isLiveJob for the row in scope as `j`.
const liveJobRowSql = () => sql`j.state < '${sql.raw(LIVE_JOB_STATE_BOUND)}'
      and (j.state in ('created', 'retry')
        or j.heartbeat_seconds is null
        or j.heartbeat_seconds = 0
        or coalesce(j.heartbeat_on, j.started_on) is null
        or coalesce(j.heartbeat_on, j.started_on) > now() - j.heartbeat_seconds * interval '2 seconds')`;

// Whether a live job is left to cut the track `segmentId` of the run `runId`
// into clips. Reads the job table once per query, as liveRunJobSql does.
export function liveTrackJobSql(runId: SQLWrapper, segmentId: SQLWrapper): SQL {
  return sql`((${runId})::text, (${segmentId})::text) in (
    select j.data->>'runId', j.data->>'segmentId' from ${sql.raw(PG_BOSS_SCHEMA)}.job j
    where j.name in (${JOB_QUEUES.splitTrack}, ${JOB_QUEUES.splitTrackDead})
      and ${liveJobRowSql()}
      and j.data->>'runId' is not null and j.data->>'segmentId' is not null
  )`;
}

// When a worker last started or finished cutting a track of any session, or
// -infinity (least and greatest pass over a null).
// pg-boss keeps finished jobs for days (startJobQueue).
export function trackQueueMovedAtSql(): SQL {
  return sql`(
    select coalesce(max(greatest(j.started_on, j.completed_on)), '-infinity') from ${sql.raw(PG_BOSS_SCHEMA)}.job j
    where j.name = ${JOB_QUEUES.splitTrack}
  )`;
}

// Cancels the run's jobs in `queues` that pg-boss still holds unfinished, in
// the caller's transaction. A restart only gets this far when none of them is
// live, so these are jobs whose worker stopped beating: left alone, the
// supervisor would fail them back into 'retry' when a worker returns, and one
// would run beside the restart's new job. Cancelling also aborts the
// handler's signal if its worker is in fact still running it.
export async function cancelUnfinishedRunJobs(
  tx: DrizzleTransactionLike,
  runId: string,
  queues: readonly string[],
): Promise<number> {
  return cancelUnfinishedJobs(tx, "runId", runId, queues);
}

// The same for a campaign's world jobs, for restarting a stuck world update:
// a world job whose worker died would otherwise come back beside the new one.
export async function cancelUnfinishedWorldJobs(
  tx: DrizzleTransactionLike,
  campaignId: string,
): Promise<number> {
  return cancelUnfinishedJobs(tx, "campaignId", campaignId, WORLD_JOB_QUEUES);
}

async function cancelUnfinishedJobs(
  tx: DrizzleTransactionLike,
  field: "runId" | "campaignId",
  value: string,
  queues: readonly string[],
): Promise<number> {
  const instance = await startJobQueue();
  const db = fromDrizzle(tx, sql);
  const result = await db.executeSql(
    `SELECT id, name FROM ${PG_BOSS_SCHEMA}.job
     WHERE name = ANY($1::text[])
       AND state < '${LIVE_JOB_STATE_BOUND}'
       AND data->>$2 = $3`,
    [[...queues], field, value],
  );
  const rows = result.rows as { id: string; name: string }[];
  for (const name of new Set(rows.map((row) => row.name))) {
    const ids = rows.filter((row) => row.name === name).map((row) => row.id);
    await instance.cancel(name, ids, { db });
  }
  return rows.length;
}

// Many jobs in one statement, for loops that would otherwise enqueue one at a
// time. A job whose id already exists is skipped, as with enqueueJob.
export async function enqueueJobs(
  tx: DrizzleTransactionLike,
  name: typeof JOB_QUEUES.transcribeSegment,
  jobs: { id: string; data: TranscribeSegmentJob }[],
): Promise<void>;
export async function enqueueJobs(
  tx: DrizzleTransactionLike,
  name: typeof JOB_QUEUES.advanceProcessingRun,
  jobs: { id: string; data: AdvanceProcessingRunJob }[],
): Promise<void>;
export async function enqueueJobs(
  tx: DrizzleTransactionLike,
  name: typeof JOB_QUEUES.detectSpeakers,
  jobs: { id: string; data: DetectSpeakersJob }[],
): Promise<void>;
export async function enqueueJobs(
  tx: DrizzleTransactionLike,
  name: typeof JOB_QUEUES.splitTrack,
  jobs: { id: string; data: SplitTrackJob }[],
): Promise<void>;
export async function enqueueJobs(
  tx: DrizzleTransactionLike,
  name: string,
  jobs: { id: string; data: object }[],
): Promise<void> {
  if (jobs.length === 0) return;
  const instance = await startJobQueue();
  await instance.insert(name, jobs, { db: fromDrizzle(tx, sql) });
}

// Backfill jobs are not tied to application rows, so they are sent outside a
// transaction and deduplicated per campaign by the queue policy instead.
// With `tx`, the job is sent in that transaction, as enqueueWorldUpdate's.
export async function enqueueCampaignBackfill(
  data: BackfillCampaignRecapsJob,
  startAfterSeconds = 0,
  tx?: DrizzleTransactionLike,
): Promise<string | null> {
  const instance = await startJobQueue();
  return instance.send(JOB_QUEUES.backfillCampaignRecaps, data, {
    singletonKey: data.campaignId,
    startAfter: startAfterSeconds,
    ...(tx ? { db: fromDrizzle(tx, sql) } : {}),
  });
}

// With `tx`, the job is sent in that transaction, so it exists exactly when
// the change that needs it commits.
export async function enqueueWorldUpdate(
  data: UpdateCampaignWorldJob,
  startAfterSeconds = 0,
  tx?: DrizzleTransactionLike,
): Promise<string | null> {
  const instance = await startJobQueue();
  return instance.send(JOB_QUEUES.updateCampaignWorld, data, {
    singletonKey: data.campaignId,
    startAfter: startAfterSeconds,
    ...(tx ? { db: fromDrizzle(tx, sql) } : {}),
  });
}

export async function enqueueRecapLinks(
  data: LinkCampaignRecapsJob,
  startAfterSeconds = 0,
  tx?: DrizzleTransactionLike,
): Promise<string | null> {
  const instance = await startJobQueue();
  return instance.send(JOB_QUEUES.linkCampaignRecaps, data, {
    singletonKey: data.campaignId,
    startAfter: startAfterSeconds,
    ...(tx ? { db: fromDrizzle(tx, sql) } : {}),
  });
}

// The schema pg-boss uses when none is configured, as here and in
// migrate-pg-boss.ts.
export const PG_BOSS_SCHEMA = "pgboss";

// The job states that mean a job will still run (pg-boss orders its job_state
// enum created < retry < active < completed < cancelled < failed).
const LIVE_JOB_STATE_BOUND = "completed";

// Queues an advance-processing-run job for each run that has no job left to
// run it. A run's first job takes the run id as its id, and pg-boss keeps a
// finished job's row for days, so sending that id again is silently skipped
// (ON CONFLICT DO NOTHING). When a run's job died without the run being
// marked (the dead-letter handler hit a database error), reconciling with the
// run id would leave it stuck, so these jobs get fresh ids instead. A run
// whose job is waiting in the dead-letter queue is left to that handler.
// Callers
// lock the runs' rows first, so two workers starting at once do not both add
// one.
export async function enqueueMissingRunJobs(
  tx: DrizzleTransactionLike,
  runIds: string[],
): Promise<string[]> {
  if (runIds.length === 0) return [];
  const instance = await startJobQueue();
  const db = fromDrizzle(tx, sql);
  const result = await db.executeSql(
    `SELECT DISTINCT data->>'runId' AS "runId"
     FROM ${PG_BOSS_SCHEMA}.job
     WHERE name = ANY($1::text[])
       AND state < '${LIVE_JOB_STATE_BOUND}'
       AND data->>'runId' = ANY($2::text[])`,
    [[JOB_QUEUES.advanceProcessingRun, JOB_QUEUES.advanceProcessingRunDead], runIds],
  );
  const live = new Set((result.rows as { runId: string }[]).map((row) => row.runId));
  const missing = runIds.filter((runId) => !live.has(runId));
  if (missing.length === 0) return [];
  await instance.insert(
    JOB_QUEUES.advanceProcessingRun,
    missing.map((runId) => ({
      id: randomUUID(),
      data: { runId } satisfies AdvanceProcessingRunJob,
    })),
    { db },
  );
  return missing;
}

// Queues speaker detection for room recordings that have no live job, under
// fresh ids: pg-boss keeps a finished job's row, so resending the first id
// (the run id) would be skipped.
export async function enqueueMissingSpeakerDetectionJobs(
  tx: DrizzleTransactionLike,
  runs: DetectSpeakersJob[],
): Promise<string[]> {
  if (runs.length === 0) return [];
  const instance = await startJobQueue();
  const db = fromDrizzle(tx, sql);
  const result = await db.executeSql(
    `SELECT DISTINCT data->>'runId' AS "runId"
     FROM ${PG_BOSS_SCHEMA}.job
     WHERE name = ANY($1::text[])
       AND state < '${LIVE_JOB_STATE_BOUND}'
       AND data->>'runId' = ANY($2::text[])`,
    [[JOB_QUEUES.detectSpeakers, JOB_QUEUES.detectSpeakersDead], runs.map((run) => run.runId)],
  );
  const live = new Set((result.rows as { runId: string }[]).map((row) => row.runId));
  const missing = runs.filter((run) => !live.has(run.runId));
  if (missing.length === 0) return [];
  await instance.insert(
    JOB_QUEUES.detectSpeakers,
    missing.map((run) => ({ id: randomUUID(), data: run })),
    { db },
  );
  return missing.map((run) => run.runId);
}

// Tracks still waiting to be split whose job was lost (say, deleted by hand),
// so a restart puts them back.
export async function enqueueMissingTrackSplitJobs(
  tx: DrizzleTransactionLike,
  tracks: SplitTrackJob[],
): Promise<void> {
  if (tracks.length === 0) return;
  const instance = await startJobQueue();
  const db = fromDrizzle(tx, sql);
  const result = await db.executeSql(
    `SELECT DISTINCT data->>'runId' AS "runId", data->>'segmentId' AS "segmentId"
     FROM ${PG_BOSS_SCHEMA}.job
     WHERE name = ANY($1::text[])
       AND state < '${LIVE_JOB_STATE_BOUND}'
       AND data->>'runId' = ANY($2::text[])`,
    [[JOB_QUEUES.splitTrack, JOB_QUEUES.splitTrackDead], tracks.map((track) => track.runId)],
  );
  const live = new Set(
    (result.rows as { runId: string; segmentId: string }[]).map(
      (row) => `${row.runId}/${row.segmentId}`,
    ),
  );
  const missing = tracks.filter((track) => !live.has(`${track.runId}/${track.segmentId}`));
  if (missing.length === 0) return;
  await instance.insert(
    JOB_QUEUES.splitTrack,
    missing.map((track) => ({ id: randomUUID(), data: track })),
    { db },
  );
}

export interface ActiveJob {
  name: string;
  id: string;
  retryCount: number;
}

// Hands jobs this worker is still running back to the queue when it shuts
// down, without spending an attempt. pg-boss counts an attempt when a job
// whose started_on is set is claimed again, so clearing started_on (as its own
// restore() does) makes the next claim the same attempt. Unlike restore(),
// each job is matched to the attempt this worker holds, so a claim that
// already lapsed to another worker is left alone. The job waits a few seconds
// before it can be claimed: the handler's own settle is matched on state =
// 'active', and the worker stops pg-boss right after this, so the settle finds
// nothing rather than landing on the next worker's claim.
//
// A stately queue (one job per campaign per state) takes the job back as
// retry rather than created, since a queued job for the same campaign may
// already hold created; one that cannot go back without a second retry job
// is left for pg-boss to fail. Either way one conflict cannot block the rest.
export async function releaseActiveJobs(jobs: ActiveJob[], delaySeconds = 10): Promise<number> {
  if (jobs.length === 0 || !starting) return 0;
  const instance = await starting;
  const result = await instance.getDb().executeSql(
    `UPDATE ${PG_BOSS_SCHEMA}.job j
     SET state = CASE WHEN j.policy = 'stately' THEN 'retry' ELSE 'created' END::${PG_BOSS_SCHEMA}.job_state,
         started_on = NULL,
         heartbeat_on = NULL,
         start_after = ${PG_BOSS_SCHEMA}.job_now() + make_interval(secs => $2)
     FROM json_to_recordset($1::json) AS r (name text, id uuid, retry_count int)
     WHERE j.name = r.name
       AND j.id = r.id
       AND j.retry_count = r.retry_count
       AND j.state = 'active'
       AND NOT (
         j.policy = 'stately'
         AND EXISTS (
           SELECT 1 FROM ${PG_BOSS_SCHEMA}.job s
           WHERE s.name = j.name
             AND s.policy = 'stately'
             AND s.state = 'retry'
             AND COALESCE(s.singleton_key, '') = COALESCE(j.singleton_key, '')
         )
       )
     RETURNING j.id`,
    [
      JSON.stringify(
        jobs.map((job) => ({ name: job.name, id: job.id, retry_count: job.retryCount })),
      ),
      delaySeconds,
    ],
  );
  return result.rows.length;
}
