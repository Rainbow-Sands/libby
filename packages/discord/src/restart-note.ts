import path from "node:path";
import { existsSync, rmSync, writeFileSync } from "./disk.ts";

const FILE_NAME = "restart-announced";

// A bot that has been up this long isn't crashing over and over.
const STAYED_UP_MS = 5 * 60_000;

export interface RestartNote {
  // The session's channel was told of a restart, and the bot has not stayed up
  // since.
  exists: () => boolean;
  write: () => void;
  // Something else was said since, which the next return has to answer.
  forget: () => void;
  // Keeps the note for the next process, unless the bot stayed up long enough.
  stop: () => void;
}

// Remembers beside the session's clips that its channel was told Libby is back
// from a restart, so a bot that keeps crashing says it once. The note goes once
// the bot has stayed up for a few minutes: the restart after that is news. A
// disk that fails means one message too many, never one too few.
export function openRestartNote(sessionDir: string): RestartNote {
  const file = path.join(sessionDir, FILE_NAME);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const removeLater = () => {
    clearTimeout(timer);
    timer = setTimeout(() => removeRestartNote(sessionDir), STAYED_UP_MS);
  };
  if (existsSync(file)) removeLater();
  return {
    exists: () => existsSync(file),
    write: () => {
      try {
        writeFileSync(file, "");
        removeLater();
      } catch (error) {
        console.error(`[session] could not note the restart message in ${sessionDir}:`, error);
      }
    },
    forget: () => {
      clearTimeout(timer);
      removeRestartNote(sessionDir);
    },
    stop: () => clearTimeout(timer),
  };
}

export function removeRestartNote(sessionDir: string): void {
  try {
    rmSync(path.join(sessionDir, FILE_NAME), { force: true });
  } catch (error) {
    console.error(`[session] could not remove the restart note in ${sessionDir}:`, error);
  }
}
