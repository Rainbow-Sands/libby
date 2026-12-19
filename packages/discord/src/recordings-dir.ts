import { tmpdir } from "node:os";
import path from "node:path";

// Where clips are written until they are uploaded. A clip's local file is the
// only copy of its audio until then, so in a container this should be a
// volume that survives the container being recreated (see docker-compose.yml).
// Read here rather than in env.ts: it is optional, and env.ts asserts the
// required variables at import time, which tests of /start can't provide.
export function recordingsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.RECORDINGS_DIR || path.join(tmpdir(), "rainbot");
}
