import type { Client } from "discord.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getRecentlyStoppedRecordings: vi.fn(),
  getSegmentAudioStatuses: vi.fn(),
  getSessionProgress: vi.fn(),
  isDatabaseUnreachable: vi.fn(),
  audioLimit: () => ({ days: null, problem: null }),
  getStoppedSessionWait: vi.fn(),
  noteUnsavedAudioTold: vi.fn(),
  settleFailureNotice: vi.fn(),
  settleNoSpeechNotice: vi.fn(),
  waitsForMissingClips: vi.fn(),
}));
vi.mock("@rainbot/db", () => db);
const notice = vi.hoisted(() => ({ closeRecordingNotice: vi.fn() }));
vi.mock("./recording-notice.ts", () => notice);

const {
  DOUBTFUL_CLIP_REASON,
  outcomeTold,
  readStopNote,
  readStopOutcome,
  stopNote,
  STRANGERS_CLIP_REASON,
} = await import("./stop-outcome.ts");
const { noteRemovedClips } = await import("./removed-clips.ts");
const { finishStoppedNotices } = await import("./stop-report.ts");

const client = {} as Client;
let dir: string;

async function clipsOnDisk(...ids: string[]) {
  await mkdir(path.join(dir, "clips"), { recursive: true });
  for (const id of ids) await writeFile(path.join(dir, "clips", `${id}.ogg`), "audio");
}
const EMPTY = "Audio clip did not contain meaningful data";
const segments = (...statuses: string[]) =>
  db.getSegmentAudioStatuses.mockResolvedValue(
    statuses.map((audioStatus, i) => ({
      segmentId: `clip-${i}`,
      audioStatus,
      error: audioStatus === "discarded" ? EMPTY : null,
    })),
  );
const status = (value: string) => db.getSessionProgress.mockResolvedValue({ status: value });

beforeEach(async () => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  dir = await mkdtemp(path.join(tmpdir(), "libby-stop-report-"));
  db.waitsForMissingClips.mockResolvedValue(false);
  db.settleFailureNotice.mockResolvedValue(undefined);
  notice.closeRecordingNotice.mockResolvedValue(true);
  status("processing");
  segments("ready");
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

describe("readStopOutcome", () => {
  it("promises a recap once every clip is saved, even with saved files left on disk", async () => {
    segments("ready", "discarded");
    await clipsOnDisk("clip-0", "clip-1");
    expect(await readStopOutcome("s1", dir)).toBe("recap");
  });

  it("warns of missing parts while a clip is only on disk", async () => {
    segments("ready", "failed");
    await clipsOnDisk("clip-1");
    expect(await readStopOutcome("s1", dir)).toBe("recap-incomplete");
  });

  it("says that audio is missing while its folder is, as nothing is on disk then", async () => {
    segments("ready", "recording");
    expect(await readStopOutcome("s1", dir)).toBe("recap-incomplete");
    segments("recording");
    expect(await readStopOutcome("s1", dir)).toBe("unsaved");
  });

  it("counts a clip the database doesn't know as not saved", async () => {
    await clipsOnDisk("clip-0", "stranger");
    expect(await readStopOutcome("s1", dir)).toBe("recap-incomplete");
  });

  it("doesn't count a stranger's clip that the disk won't delete", async () => {
    await clipsOnDisk("clip-0", "stranger");
    noteRemovedClips(dir, ["stranger"], ["alice"]);
    expect(await readStopOutcome("s1", dir)).toBe("recap");
  });

  it("says the recap waits only when Libby will start it herself", async () => {
    status("failed");
    segments("failed");
    await clipsOnDisk("clip-0");
    expect(await readStopOutcome("s1", dir)).toBe("failed");
    db.waitsForMissingClips.mockResolvedValue(true);
    expect(await readStopOutcome("s1", dir)).toBe("unsaved");
  });

  it("doesn't say Libby still has audio that is gone", async () => {
    status("failed");
    segments("failed");
    db.waitsForMissingClips.mockResolvedValue(true);
    expect(await readStopOutcome("s1", dir)).toBe("failed");
  });

  it("knows a session in which nobody spoke", async () => {
    segments("discarded");
    const heardAll = { heardAll: true };
    expect(await readStopOutcome("s1", dir, heardAll)).toBe("silent");
    // Though the worker was done with it already.
    status("done");
    expect(await readStopOutcome("s1", dir, heardAll)).toBe("silent");
    segments();
    await clipsOnDisk("stranger");
    expect(await readStopOutcome("s1", dir, heardAll)).toBe("unknown");
  });

  it("knows a session in which only a stranger spoke, and has the worker say nothing", async () => {
    const heard = { heardAll: true, strangersHeard: true };
    const rows = (...errors: string[]) =>
      db.getSegmentAudioStatuses.mockResolvedValue(
        errors.map((error, i) => ({ segmentId: `clip-${i}`, audioStatus: "discarded", error })),
      );
    rows(EMPTY, STRANGERS_CLIP_REASON);
    expect(await readStopOutcome("s1", dir, heard)).toBe("strangers");
    // Its clip may never have reached the database.
    rows();
    expect(await readStopOutcome("s1", dir, heard)).toBe("strangers");
    expect(stopNote("strangers")).toBeNull();
    await outcomeTold("s1", "strangers");
    expect(db.settleNoSpeechNotice).toHaveBeenCalledExactlyOnceWith("s1");

    // Something else was lost, or someone from the session spoke.
    rows(STRANGERS_CLIP_REASON, "ffmpeg was killed by SIGKILL");
    expect(await readStopOutcome("s1", dir, heard)).toBe("unknown");
    rows(STRANGERS_CLIP_REASON);
    expect(await readStopOutcome("s1", dir, { ...heard, heardAll: false })).toBe("unknown");
    // Taken out by someone else, so this process can't tell what it was.
    expect(await readStopOutcome("s1", dir, { heardAll: true })).toBe("unknown");
    segments("ready");
    expect(await readStopOutcome("s1", dir, heard)).toBe("recap");
  });

  it("has the worker say nothing when nothing tells whose the clips are", async () => {
    await mkdir(path.join(dir, "unusable"));
    segments();
    expect(await readStopOutcome("s1", dir)).toBe("unknown");
    await writeFile(path.join(dir, "unusable", "clip.ogg"), "audio");
    expect(await readStopOutcome("s1", dir, { restarted: true })).toBe("unplaced");
    expect(stopNote("unplaced")).toBe(
      "After a restart, Libby couldn't tell whose voices she had recorded. She won't use that audio, so there won't be a recap.",
    );
    await outcomeTold("s1", "unplaced");
    expect(db.settleNoSpeechNotice).toHaveBeenCalledExactlyOnceWith("s1");
    // Not while a clip of the session may still be used.
    await clipsOnDisk("other");
    expect(await readStopOutcome("s1", dir, { restarted: true })).toBe("unknown");
    await rm(path.join(dir, "clips"), { recursive: true });
    // Nor when that isn't why it was set aside.
    expect(await readStopOutcome("s1", dir)).toBe("set-aside");
    await writeFile(path.join(dir, "unusable", "clip.json"), "{}");
    expect(await readStopOutcome("s1", dir, { restarted: true })).toBe("set-aside");
    expect(stopNote("set-aside")).toBeNull();
    await outcomeTold("s1", "set-aside");
    expect(db.settleNoSpeechNotice).toHaveBeenCalledTimes(2);
    expect(await readStopOutcome("s1", dir, { doubtful: true })).toBe("unplaced");
    // The rest of the session is written up, or it failed, which is told.
    segments("ready");
    expect(await readStopOutcome("s1", dir)).toBe("recap");
    segments();
    status("failed");
    expect(await readStopOutcome("s1", dir)).toBe("unknown");

    await rm(path.join(dir, "unusable"), { recursive: true });
    status("processing");
    db.getSegmentAudioStatuses.mockResolvedValue([
      { segmentId: "clip-0", audioStatus: "discarded", error: DOUBTFUL_CLIP_REASON },
    ]);
    expect(await readStopOutcome("s1", dir)).toBe("unplaced");
  });

  it("doesn't say nobody spoke when it can't be sure", async () => {
    segments("discarded");
    // After a restart.
    expect(await readStopOutcome("s1", dir)).toBe("unknown");
    db.getSegmentAudioStatuses.mockResolvedValue([
      { segmentId: "clip-0", audioStatus: "discarded", error: EMPTY },
      { segmentId: "clip-1", audioStatus: "discarded", error: "ffmpeg was killed by SIGKILL" },
    ]);
    expect(await readStopOutcome("s1", dir, { heardAll: true })).toBe("unknown");
  });

  it.each([
    ["is still being uploaded", "recording"],
    ["failed to upload", "failed"],
  ])("promises no recap while the only clip %s", async (_case, audioStatus) => {
    segments(audioStatus);
    await clipsOnDisk("clip-0");
    expect(await readStopOutcome("s1", dir)).toBe("unsaved");
  });

  it("promises nothing more once the session is finished", async () => {
    status("done");
    expect(await readStopOutcome("s1", dir)).toBe("finished");
    expect(stopNote("finished")).toBeNull();
  });

  it("says a session is unclosed while the database has it open", async () => {
    status("closing");
    expect(await readStopOutcome("s1", dir)).toBe("unclosed");
  });

  it("answers unknown when the database fails or hangs", async () => {
    db.getSessionProgress.mockRejectedValue(new Error("down"));
    expect(await readStopOutcome("s1", dir)).toBe("unknown");

    vi.useFakeTimers();
    db.getSessionProgress.mockReturnValue(new Promise(() => {}));
    const outcome = readStopOutcome("s1", dir);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toBe("unknown");
  });

  it("waits for a database that is only slow", async () => {
    const progress = await db.getSessionProgress();
    vi.useFakeTimers();
    db.getSessionProgress.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(progress), 20_000)),
    );
    const outcome = readStopOutcome("s1", dir);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await outcome).not.toBe("unknown");
  });
});

describe("the note while no audio is saved", () => {
  it("says so when the recap waits for a subscription as well", async () => {
    vi.stubEnv("WEB_URL", "https://libby.example");
    db.getStoppedSessionWait.mockResolvedValue({
      campaignId: "campaign-1",
      waits: true,
      transcribed: false,
    });
    const { note } = await readStopNote("unsaved", "s1");
    vi.unstubAllEnvs();
    expect(note).toBe(
      "Libby hasn't been able to save the audio yet. She still has it and will keep trying. The recap will be posted here once the audio is saved and this campaign has an active subscription. See <https://libby.example/campaigns/campaign-1>.",
    );
  });

  it("promises the recap once it is saved otherwise", async () => {
    db.getStoppedSessionWait.mockResolvedValue({ campaignId: "campaign-1", waits: false });
    const { note } = await readStopNote("unsaved", "s1");
    expect(note).toBe(
      "Libby hasn't been able to save the audio yet. She still has it and will keep trying. The recap has to wait until it's saved.",
    );
  });
});

describe("outcomeTold", () => {
  it("records that the channel knows some audio isn't saved, only when it was told that", async () => {
    for (const outcome of ["recap", "failed", "silent", "finished", "unknown"] as const) {
      await outcomeTold("s1", outcome);
    }
    expect(db.noteUnsavedAudioTold).not.toHaveBeenCalled();
    await outcomeTold("s1", "recap-incomplete");
    expect(db.noteUnsavedAudioTold).toHaveBeenCalledExactlyOnceWith("s1");
    await outcomeTold("s2", "unsaved");
    expect(db.noteUnsavedAudioTold).toHaveBeenLastCalledWith("s2");
  });

  // Nothing else would do it, and the worker would then post its notice too.
  describe("when the database fails", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("tries less often the longer it stays away", async () => {
      db.settleFailureNotice.mockReset().mockRejectedValue(new Error("down"));
      await outcomeTold("s1", "failed");
      const triesIn = async (minutes: number) => {
        const before = db.settleFailureNotice.mock.calls.length;
        await vi.advanceTimersByTimeAsync(minutes * 60_000);
        return db.settleFailureNotice.mock.calls.length - before;
      };
      expect(await triesIn(3)).toBeGreaterThanOrEqual(15);
      await triesIn(12);
      expect(await triesIn(10)).toBeLessThanOrEqual(2);
      // Each try is a line in the log.
      expect(await triesIn(23 * 60)).toBeLessThan(300);
      db.settleFailureNotice.mockReset();
      await triesIn(5);
    });

    it("doesn't reject or wait, and tries again until it is told", async () => {
      db.settleFailureNotice.mockReset();
      for (let i = 0; i < 9; i++) db.settleFailureNotice.mockRejectedValueOnce(new Error("down"));
      await expect(outcomeTold("s1", "failed")).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(db.settleFailureNotice).toHaveBeenCalledTimes(10);
      expect(db.settleFailureNotice).toHaveBeenLastCalledWith("s1", "told");
    });

    it("stops once the message says something else", async () => {
      db.settleFailureNotice.mockReset().mockRejectedValue(new Error("down"));
      await outcomeTold("s1", "unsaved");
      const tries = db.settleFailureNotice.mock.calls.length;
      await outcomeTold("s1", "recap");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(db.settleFailureNotice.mock.calls.length).toBeLessThanOrEqual(tries + 1);
      db.settleFailureNotice.mockReset();
    });
  });
});

describe("finishStoppedNotices", () => {
  it("finishes only notices a restart left at an interim text", async () => {
    db.getRecentlyStoppedRecordings.mockResolvedValue([
      { runId: "run-1", sessionId: "s1", sessionDir: dir },
    ]);

    await finishStoppedNotices(client);

    expect(notice.closeRecordingNotice).toHaveBeenCalledExactlyOnceWith(
      client,
      "run-1",
      "The recap will be posted here when it's ready.",
      {
        noTranscript: false,
        onlyIfSaying: [
          "Libby is saving the audio.",
          "Libby couldn't save the session yet and is looking into it.",
        ],
      },
    );
  });

  it("waits for a database that is away", async () => {
    db.isDatabaseUnreachable.mockReturnValue(true);
    db.getRecentlyStoppedRecordings
      .mockRejectedValueOnce(new Error("away"))
      .mockRejectedValueOnce(new Error("away"))
      .mockResolvedValue([{ runId: "run-1", sessionId: "s1", sessionDir: dir }]);
    await finishStoppedNotices(client, 1);
    expect(notice.closeRecordingNotice).toHaveBeenCalledOnce();
  });

  it("never rejects when the database refuses", async () => {
    db.isDatabaseUnreachable.mockReturnValue(false);
    db.getRecentlyStoppedRecordings.mockRejectedValue(new Error("bad query"));
    await expect(finishStoppedNotices(client)).resolves.toBeUndefined();
  });
});
