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

// Where a session is recorded when that one can't take a file. By default a new
// container starts without it, so it is only for when Libby couldn't record at all.
export function fallbackDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.RECORDINGS_FALLBACK_DIR || path.join(tmpdir(), "rainbot-fallback");
}

// As they are set: RECORDINGS_DIR, then the fallback unless it is the same.
export function configuredDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([recordingsDir(env), fallbackDir(env)].map((dir) => path.resolve(dir)))];
}

// A fallback folder that somebody else may have made or can write to
// (folder-choice.ts): they could plant a note in it, or delete audio.
let refused: string | null = null;
export const refuseFallback = (dir: string | null): void => void (refused = dir);
export const isRefused = (dir: string): boolean => dir === refused;

// Everywhere that sessions, clips and notes may be. Whatever looks for them has
// to look in each.
export function recordingsDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return configuredDirs(env).filter((dir, at) => at === 0 || !isRefused(dir));
}

// The directory that a session would have in the other place, where its notes go
// when its own disk refuses them (note-places.ts). Null for one that is in neither.
export function otherSessionDir(sessionDir: string): string | null {
  const guildDir = path.dirname(path.resolve(sessionDir));
  const root = path.dirname(guildDir);
  const dirs = recordingsDirs();
  const other = dirs.includes(root) && dirs.find((dir) => dir !== root);
  return other ? path.join(other, path.basename(guildDir), path.basename(sessionDir)) : null;
}
