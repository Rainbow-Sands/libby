import { warnAboutSharedBucket } from "@rainbot/storage";
import { runSessionWorker } from "./session-worker.ts";

const controller = new AbortController();
let stopping = false;

function shutdown(): void {
  if (stopping) return;
  stopping = true;
  console.log("[worker] shutting down...");
  controller.abort();
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

warnAboutSharedBucket();
await runSessionWorker(controller.signal);
// Released handlers may still be waiting on a model; their jobs are back in
// the queue, so nothing is lost by not waiting for them.
// Exit once the last log lines are written; a pipe to Docker is asynchronous.
process.stdout.write("", () => process.exit(0));
