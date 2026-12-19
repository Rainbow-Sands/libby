// Creates the audio and artifact buckets named in the root .env, waiting for
// the store to come up first. Safe to run again: existing buckets are left
// alone. Run by `pnpm dev:setup`; meant for local development storage.
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { getArtifactStorage, getAudioStorage } from "../src/index.ts";

try {
  loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
} catch {
  // No root .env; use the environment as it is.
}

const WAIT_MS = 60_000;
const storages = [getAudioStorage(), getArtifactStorage()];
const deadline = Date.now() + WAIT_MS;

for (const storage of storages) {
  for (;;) {
    try {
      const result = await storage.ensureBucket();
      console.log(
        `Bucket ${storage.bucket}: ${result === "created" ? "created" : "already there"}`,
      );
      break;
    } catch (error) {
      if (Date.now() > deadline) {
        console.error(
          `Couldn't reach object storage at ${process.env.S3_ENDPOINT || "AWS S3"} to create ${storage.bucket}.`,
        );
        throw error;
      }
      await sleep(1000);
    }
  }
}
