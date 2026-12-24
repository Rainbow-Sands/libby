import { readdir } from "node:fs/promises";
import path from "node:path";
import { saveRecorderProblem, type RecorderProblemState } from "@rainbot/db";
import { getActiveSessions } from "./recording.ts";
import {
  findRecordingsDir,
  freeBytes,
  MIN_FALLBACK_BYTES,
  recordingsDirs,
} from "./recordings-dir.ts";
import { readRemovedClips } from "./removed-clips.ts";

const isMissing = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

async function list(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

// Whether a session's directory holds audio that would be lost with it: it is
// being recorded there, or a clip isn't uploaded yet. One in unusable/, or one that is being
// removed, never will be. A directory with only notes has no clips/.
async function holdsAudio(sessionDir: string): Promise<boolean> {
  if (!(await list(sessionDir)).includes("clips")) return false;
  const id = path.basename(sessionDir);
  if (getActiveSessions().some(({ sessionId }) => sessionId === id)) return true;
  const removed = readRemovedClips(sessionDir);
  return (await list(path.join(sessionDir, "clips"))).some((file) => {
    const { name, ext } = path.parse(file);
    return ext === ".ogg" && !(Array.isArray(removed) && removed.includes(name));
  });
}

// Rejects when the disk doesn't say.
async function hasAudioIn(root: string): Promise<boolean> {
  for (const guildId of await list(root)) {
    for (const sessionId of await list(path.join(root, guildId))) {
      if (await holdsAudio(path.join(root, guildId, sessionId))) return true;
    }
  }
  return false;
}

async function findState(): Promise<RecorderProblemState | null> {
  const [usual, fallback] = recordingsDirs();
  const dir = await findRecordingsDir();
  if (!dir) return "none";
  if (dir !== usual) return "fallback";
  const free = await freeBytes(usual);
  if (free !== null && free < MIN_FALLBACK_BYTES) {
    console.error(`[recordings] only ${Math.floor(free / 2 ** 20)} MB left in ${usual}`);
  }
  return fallback && (await hasAudioIn(fallback)) ? "waiting" : null;
}

let checking: Promise<void> | null = null;
let again = false;

// Keeps the entry about the recordings folder on the failures page up to date. It
// goes away only after a write that worked and a look at the fallback folder.
// Called during another check, it checks once more after that. Never rejects.
export function checkRecordingsFolder(): Promise<void> {
  again = true;
  checking ??= (async () => {
    while (again) {
      again = false;
      try {
        await saveRecorderProblem("recordings-folder", await findState());
      } catch (error) {
        console.error("[recordings] could not check the recordings folder:", error);
      }
    }
    checking = null;
  })();
  return checking;
}
