import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { noteRemovedClips } from "../../discord/src/removed-clips.ts";
import { db } from "./client.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import { sessions } from "./schema.ts";
import { startRecording } from "./testing/fixtures.ts";
import { getUnusedClips, listUnusedClips } from "./unused-clips.ts";

// The bot's pass over what closed sessions left on its disk, with what the
// failures page and the session page read of it afterwards.

for (const name of ["DISCORD_TOKEN", "WEB_URL", "S3_BUCKET_ARTIFACT", "S3_BUCKET_AUDIO"]) {
  vi.stubEnv(name, "test");
}
vi.stubEnv("S3_REGION", "test");
vi.stubEnv("SECRETS_KEY", "0".repeat(64));
const { retryUnsavedClips } = await import("../../discord/src/unsaved-clips.ts");

let root: string;
let sessionId: string;
let sessionDir: string;
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  root = await mkdtemp(path.join(tmpdir(), "unused-clips-pass-"));
  const recording = await startRecording();
  ({ sessionId } = recording);
  sessionDir = path.join(root, "guild-1", sessionId);
  await db
    .update(sessions)
    .set({ sessionDir, guildId: "guild-1" })
    .where(eq(sessions.id, sessionId));
  await beginClosingSession(sessionId, recording.runId);
  await finishClosingSession(sessionId, recording.runId);
  await mkdir(path.join(sessionDir, "unusable"), { recursive: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const setAside = (name: string) =>
  writeFile(path.join(sessionDir, "unusable", `${name}.ogg`), Buffer.alloc(1024));
const pages = async () => ({
  failures: (await listUnusedClips())[0]?.clips ?? 0,
  session: (await getUnusedClips(sessionId)) ?? 0,
});

it("counts no stranger's clip on either page when it finishes removing it", async () => {
  await setAside("stranger");
  noteRemovedClips(sessionDir, ["stranger"], ["alice"]);
  await retryUnsavedClips(root);
  await expect(readdir(path.join(sessionDir, "unusable"))).rejects.toThrow("ENOENT");
  expect(await pages()).toEqual({ failures: 0, session: 0 });
});

it("still counts somebody else's beside it, in this pass and the next", async () => {
  await setAside("stranger");
  await setAside("player");
  noteRemovedClips(sessionDir, ["stranger"], ["alice"]);
  for (let pass = 0; pass < 2; pass++) {
    await retryUnsavedClips(root);
    expect(await readdir(path.join(sessionDir, "unusable"))).toEqual(["player.ogg"]);
    expect(await pages()).toEqual({ failures: 1, session: 1 });
  }
});
