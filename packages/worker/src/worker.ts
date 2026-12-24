import { announceAudioLimit, keepLogPrivate, limitQueries } from "@rainbot/db";
import { warnAboutSharedBucket } from "@rainbot/storage";
import { runSessionWorker } from "./session-worker.ts";

keepLogPrivate();

// A query on a connection gone silent would hold up its job, and all that
// waits for it, for many minutes.
limitQueries();

// All of a shutdown, from the signal on, whatever it waits for: also a query of
// a worker that was still starting. Docker kills the worker after 30 seconds.
const SHUTDOWN_LIMIT_MS = 25_000;

const controller = new AbortController();
let stopping = false;

function shutdown(): void {
  if (stopping) return;
  stopping = true;
  console.log("[worker] shutting down...");
  controller.abort();
  setTimeout(() => {
    console.error("[worker] the shutdown took too long, exiting without the rest of it");
    exit(1);
  }, SHUTDOWN_LIMIT_MS);
}

// Once the last log lines are written; a pipe to Docker is asynchronous.
function exit(code: number): void {
  process.stdout.write("", () => process.exit(code));
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

warnAboutSharedBucket();
void announceAudioLimit("worker");
await runSessionWorker(controller.signal);
// Released handlers may still be waiting on a model; their jobs are back in
// the queue, so nothing is lost by not waiting for them.
exit(0);
