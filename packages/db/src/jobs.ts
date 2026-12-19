import { sql } from "drizzle-orm";
import { PgBoss, fromDrizzle, type DrizzleTransactionLike, type Queue } from "pg-boss";
import { pgConnectionString } from "./connection.ts";

export const JOB_QUEUES = {
  transcribeSegment: "transcribe-segment",
  transcribeSegmentDead: "transcribe-segment-dead",
  advanceProcessingRun: "advance-processing-run",
  advanceProcessingRunDead: "advance-processing-run-dead",
  backfillCampaignRecaps: "backfill-campaign-recaps",
  updateCampaignWorld: "update-campaign-world",
  linkCampaignRecaps: "link-campaign-recaps",
} as const;

export interface TranscribeSegmentJob {
  jobId: string;
  sessionId: string;
  runId: string;
  segmentId: string;
}

export interface AdvanceProcessingRunJob {
  runId: string;
  // Set on the one job per run that posts the recap link, so it gets its own
  // retries and its dead letter marks only the notification failed.
  notice?: "ready";
}

export interface BackfillCampaignRecapsJob {
  campaignId: string;
}

export interface UpdateCampaignWorldJob {
  campaignId: string;
}

export interface LinkCampaignRecapsJob {
  campaignId: string;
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
  expireInSeconds: 24 * 60 * 60,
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
  expireInSeconds: 24 * 60 * 60,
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
} as const satisfies QueueDefinition;

// World updates for a campaign must run one session at a time, oldest first,
// so the queue is "stately" per campaign like the recap backfill. Each job
// applies one session and re-enqueues itself while sessions remain.
const WORLD_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 30 * 60,
} as const satisfies QueueDefinition;

// Recap linking also runs one session at a time per campaign, re-enqueueing
// itself while recaps remain unlinked.
const LINK_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 15 * 60,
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
  boss = new PgBoss({
    connectionString: pgConnectionString(connectionString),
    migrate: false,
    schedule: false,
    supervise: workerMode,
    useListenNotify: workerMode,
    max: workerMode ? 10 : 2,
  });
  boss.on("error", (error) => console.error("[pg-boss]", error));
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

export async function stopJobQueue(): Promise<void> {
  if (!starting) return;
  const instance = await starting;
  await instance.stop({ graceful: true });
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
  name: string,
  jobs: { id: string; data: object }[],
): Promise<void> {
  if (jobs.length === 0) return;
  const instance = await startJobQueue();
  await instance.insert(name, jobs, { db: fromDrizzle(tx, sql) });
}

// Backfill jobs are not tied to application rows, so they are sent outside a
// transaction and deduplicated per campaign by the queue policy instead.
export async function enqueueCampaignBackfill(
  data: BackfillCampaignRecapsJob,
  startAfterSeconds = 0,
): Promise<string | null> {
  const instance = await startJobQueue();
  return instance.send(JOB_QUEUES.backfillCampaignRecaps, data, {
    singletonKey: data.campaignId,
    startAfter: startAfterSeconds,
  });
}

export async function enqueueWorldUpdate(
  data: UpdateCampaignWorldJob,
  startAfterSeconds = 0,
): Promise<string | null> {
  const instance = await startJobQueue();
  return instance.send(JOB_QUEUES.updateCampaignWorld, data, {
    singletonKey: data.campaignId,
    startAfter: startAfterSeconds,
  });
}

export async function enqueueRecapLinks(
  data: LinkCampaignRecapsJob,
  startAfterSeconds = 0,
): Promise<string | null> {
  const instance = await startJobQueue();
  return instance.send(JOB_QUEUES.linkCampaignRecaps, data, {
    singletonKey: data.campaignId,
    startAfter: startAfterSeconds,
  });
}
