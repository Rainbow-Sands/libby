import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const FILE_NAME = "removed-clips.json";

const noteFile = (sessionDir: string) => path.join(sessionDir, FILE_NAME);

// Remembers beside the session's clips which of them are being removed, for a
// bot that crashes before they are gone everywhere: nothing else says that they
// weren't the session's. Synchronous, so it is there before anything is
// removed. A failure is only logged, as the removal goes on either way.
export function noteRemovedClips(sessionDir: string, segmentIds: Iterable<string>): void {
  const file = noteFile(sessionDir);
  try {
    mkdirSync(sessionDir, { recursive: true });
    // Beside the old one before replacing it, so a crash leaves one of them whole.
    writeFileSync(`${file}.tmp`, JSON.stringify([...segmentIds]));
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.error(`[session] could not note the clips to remove in ${sessionDir}:`, error);
  }
}

// The clips whose removal is not finished, null without any. Throws when the
// disk fails to say.
export function readRemovedClips(sessionDir: string): string[] | null {
  let json: string;
  try {
    json = readFileSync(noteFile(sessionDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(json) as string[];
}

export function forgetRemovedClips(sessionDir: string): void {
  try {
    rmSync(noteFile(sessionDir), { force: true });
  } catch (error) {
    // Removing them again changes nothing.
    console.error(`[session] could not delete the removal note in ${sessionDir}:`, error);
  }
}
