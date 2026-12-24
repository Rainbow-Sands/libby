import path from "node:path";
import {
  getKnownSessionIds,
  getRecorderProblem,
  saveRecorderProblem,
  type RecorderProblemState,
} from "@rainbot/db";
import { readdir } from "./disk.ts";
import { findRecordingsDir, takesFiles } from "./folder-choice.ts";
import { getActiveSessions } from "./recording.ts";
import { configuredDirs, isRefused } from "./recordings-dir.ts";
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
  if (isLive(sessionDir)) return true;
  const removed = readRemovedClips(sessionDir);
  return (await list(path.join(sessionDir, "clips"))).some((file) => {
    const { name, ext } = path.parse(file);
    return ext === ".ogg" && !(Array.isArray(removed) && removed.includes(name));
  });
}

const isLive = (sessionDir: string) =>
  getActiveSessions().some(({ sessionId }) => sessionId === path.basename(sessionDir));

// Sessions already said to be unknown to the database.
const strange = new Set<string>();

// "unreadable" when none was found, but not everything could be looked at. Audio of a
// session that the database doesn't know is never uploaded, so nothing waits for it.
async function findAudioIn(root: string): Promise<"some" | "none" | "unreadable"> {
  let unreadable = false;
  const failed = (error: unknown): never[] => {
    if (!unreadable) console.error(`[recordings] can't look for audio in ${root}:`, error);
    unreadable = true;
    return [];
  };
  const holding: string[] = [];
  const guildIds = await readdir(root).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? [] : failed(error),
  );
  for (const guildId of guildIds) {
    for (const sessionId of await list(path.join(root, guildId)).catch(failed)) {
      const sessionDir = path.join(root, guildId, sessionId);
      if ((await holdsAudio(sessionDir).catch(failed)) === true) holding.push(sessionDir);
    }
  }
  const known = new Set(await getKnownSessionIds(holding.map((dir) => path.basename(dir))));
  const waiting = holding.filter((dir) => {
    if (known.has(path.basename(dir)) || isLive(dir)) return true;
    if (!strange.has(dir)) {
      console.error(
        `[recordings] the database doesn't know the session in ${dir}, so its audio stays there and is never uploaded`,
      );
    }
    strange.add(dir);
    return false;
  });
  if (waiting.length) return "some";
  return unreadable ? "unreadable" : "none";
}

// Whether each server's own folder there takes files, for those that have one.
async function everyServerWorks(root: string): Promise<boolean> {
  for (const guildId of await list(root).catch(() => [])) {
    if (/^\d+$/.test(guildId) && !(await takesFiles(path.join(root, guildId)))) return false;
  }
  return true;
}

async function findState(): Promise<RecorderProblemState | null> {
  const dir = await findRecordingsDir();
  const [usual, fallback] = configuredDirs();
  if (dir !== null && dir !== usual) return "fallback";
  if (dir && !(await everyServerWorks(dir))) return "fallback";
  let audio: Awaited<ReturnType<typeof findAudioIn>> = "none";
  if (fallback) audio = isRefused(fallback) ? "unreadable" : await findAudioIn(fallback);
  if (audio === "unreadable") {
    // A fallback folder that was never used holds nothing that could be lost.
    const before = (await getRecorderProblem("recordings-folder"))?.state ?? "none";
    if (before === "none") audio = "none";
  }
  if (!dir) return audio === "none" ? "none" : "none-waiting";
  if (audio === "none") return null;
  return audio === "some" ? "waiting" : "unread";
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
