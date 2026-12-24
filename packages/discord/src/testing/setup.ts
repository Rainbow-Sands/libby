import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";

// No test may write to the fallback folder of a bot that runs on this computer,
// or find what another test left there.
const dir = path.join(tmpdir(), `rainbot-test-fallback-${randomUUID()}`);
process.env.RECORDINGS_FALLBACK_DIR = dir;
afterEach(() => rmSync(dir, { recursive: true, force: true }));
