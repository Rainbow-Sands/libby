import type { SilentRecordings } from "@rainbot/db";
import { describe, expect, it } from "vitest";
import * as texts from "./silent-recordings.ts";

// As a reader sees them: without the marks around names (isolateName).
const plain = (text: string) => text.replace(/[\u2068\u2069]/g, "");
const silentRecordingsSummary = (silent: SilentRecordings) =>
  plain(texts.silentRecordingsSummary(silent));
const silentRecordingsNote = (...args: Parameters<typeof texts.silentRecordingsNote>) => {
  const note = texts.silentRecordingsNote(...args);
  return note && plain(note);
};
const silentRecordingsAdvice = (...args: Parameters<typeof texts.silentRecordingsAdvice>) =>
  plain(texts.silentRecordingsAdvice(...args));

// [name, silent files, the player's files], with `others` files of players Libby heard.
function files(others: number, ...players: [string | null, number, number][]): SilentRecordings {
  return {
    total: others + players.reduce((sum, [, , of]) => sum + of, 0),
    players: players.map(([username, silent, of]) => ({ username, silent, of })),
    nobody: false,
    tookTrialSlot: true,
  };
}

const both = { hasTranscript: true, hasRecap: true };
const neither = { hasTranscript: false, hasRecap: false };
const done = { status: "done", kept: both } as const;
const working = { status: "transcribing", kept: neither } as const;
const IT = "There may be no speech in it, or it may be too quiet for her.";
const THEM = "There may be no speech in them, or they may be too quiet for her.";

const advice = (silent: SilentRecordings) => silentRecordingsAdvice(silent, { onTrial: false });

describe("files in which Libby couldn't hear anyone", () => {
  it.each([
    [files(2, ["Morgan", 1, 1]), "Morgan's recording", "it"],
    [files(2, ["Morgan", 1, 1], ["Pip", 1, 1]), "Morgan's and Pip's recordings", "them"],
    [
      files(2, ["Morgan", 1, 1], ["Pip", 1, 1], ["Quill", 1, 1]),
      "Morgan's, Pip's and Quill's recordings",
      "them",
    ],
    [files(2, ["Morgan", 2, 2]), "Morgan's recordings", "them"],
    [files(0, ["Morgan", 1, 3]), "one of Morgan's recordings", "it"],
    [files(0, ["Morgan", 2, 3]), "two of Morgan's recordings", "them"],
    [files(0, ["Morgan", 12, 13]), "12 of Morgan's recordings", "them"],
    [files(0, ["Morgan", 1, 1], ["Pip", 1, 2]), "Morgan's recording and one of Pip's", "them"],
    [
      files(0, ["Morgan", 1, 2], ["Pip", 2, 3]),
      "one of Morgan's recordings and two of Pip's",
      "them",
    ],
    [files(1, [null, 1, 1]), "a player's recording", "it"],
    [files(1, [null, 2, 2]), "a player's recordings", "them"],
    [files(1, [null, 1, 1], [null, 1, 1]), "two players' recordings", "them"],
    [files(1, [null, 1, 1], ["Morgan", 1, 1]), "Morgan's and another player's recordings", "them"],
    [
      files(1, ["Morgan", 1, 1], [null, 1, 1], [null, 1, 1]),
      "Morgan's and two other players' recordings",
      "them",
    ],
    [files(0, [null, 1, 3]), "one of a player's recordings", "it"],
    [
      files(0, [null, 1, 2], ["Morgan", 1, 2]),
      "one of Morgan's recordings and one of another player's",
      "them",
    ],
    [
      files(0, [null, 1, 1], [null, 1, 2]),
      "a player's recording and one of another player's",
      "them",
    ],
  ])("names whose they are: %j", (silent, whose, it_) => {
    expect(silentRecordingsSummary(silent)).toBe(`Libby couldn't hear anyone in ${whose}.`);
    expect(silentRecordingsNote(silent, done)).toBe(
      `Libby couldn't hear anyone in ${whose}, so nothing from ${it_} is in the transcript or recap. ${it_ === "it" ? IT : THEM}`,
    );
  });

  it("says what misses them, as far as the session has got", () => {
    const morgan = files(1, ["Morgan", 1, 1]);
    const start = "Libby couldn't hear anyone in Morgan's recording, so nothing from it";
    expect(silentRecordingsNote(morgan, working)).toBe(
      `${start} will be in the transcript or recap. ${IT}`,
    );
    const transcript = { hasTranscript: true, hasRecap: false };
    for (const status of ["done", "failed"] as const) {
      expect(silentRecordingsNote(morgan, { status, kept: transcript })).toBe(
        `${start} is in the transcript. ${IT}`,
      );
    }
    // Another file couldn't be used for a different reason, which isn't hidden.
    expect(silentRecordingsNote(morgan, { status: "done", kept: neither })).toBe(
      `Libby couldn't hear anyone in Morgan's recording. ${IT}`,
    );
    // The failure panel says why there is nothing.
    expect(silentRecordingsNote(morgan, { status: "failed", kept: neither })).toBeNull();
  });

  it("says when it is all of them", () => {
    const all = files(0, ["Morgan", 1, 1], ["Pip", 2, 2]);
    expect(silentRecordingsSummary(all)).toBe(
      "Libby couldn't hear anyone in any of the recordings.",
    );
    expect(silentRecordingsNote(all, { status: "done", kept: neither })).toBe(
      `Libby couldn't hear anyone in any of the recordings, so there is no transcript or recap. ${THEM}`,
    );
    expect(silentRecordingsNote(all, working)).toBe(
      `Libby couldn't hear anyone in any of the recordings, so there will be no transcript or recap. ${THEM}`,
    );
    const only = files(0, ["Morgan", 1, 1]);
    expect(silentRecordingsSummary(only)).toBe("Libby couldn't hear anyone in the recording.");
    expect(silentRecordingsNote(only, { status: "done", kept: neither })).toBe(
      `Libby couldn't hear anyone in the recording, so there is no transcript or recap. ${IT}`,
    );
    expect(silentRecordingsNote(only, working)).toBe(
      `Libby couldn't hear anyone in the recording, so there will be no transcript or recap. ${IT}`,
    );
  });

  it("says it is all of them when nobody was heard in the others either", () => {
    // Morgan's gave no clips, and those of the others only noise.
    const noise = { ...files(2, ["Morgan", 1, 1]), nobody: true };
    expect(silentRecordingsSummary(noise)).toBe(
      "Libby couldn't hear anyone in any of the recordings.",
    );
    expect(silentRecordingsNote(noise, { status: "done", kept: neither })).toBe(
      `Libby couldn't hear anyone in any of the recordings, so there is no transcript or recap. ${THEM}`,
    );
    for (const silent of [noise, { ...files(1, ["Morgan", 1, 2]), nobody: true }]) {
      expect(silentRecordingsAdvice(silent, { onTrial: true })).toBe(
        "Play the files to check. If someone does speak in them, make them louder. Then, once you have all of this session's recordings at hand, delete this session and upload them all again. Libby will transcribe everything again, which uses another free trial session.",
      );
    }
  });

  it("tells how to upload them again", () => {
    const again =
      " Then, once you have all of this session's recordings at hand, delete this session and upload them all again. Libby will transcribe everything again.";
    expect(advice(files(2, ["Morgan", 1, 1]))).toBe(
      `Play the file to check. If someone does speak in it, make it louder.${again}`,
    );
    for (const several of [files(1, ["Morgan", 1, 1], ["Pip", 1, 1]), files(0, ["Morgan", 2, 2])]) {
      expect(advice(several)).toBe(
        `Play the files to check. If someone does speak in them, make them louder.${again}`,
      );
    }
    expect(advice(files(0, ["Morgan", 1, 3]))).toBe(
      `Play Morgan's recordings to check. If one is very quiet but someone does speak in it, make it louder.${again}`,
    );
    expect(advice(files(0, ["Morgan", 2, 3]))).toBe(
      `Play Morgan's recordings to check. If any are very quiet but someone does speak in them, make those louder.${again}`,
    );
    expect(advice(files(0, ["Morgan", 1, 1], ["Pip", 1, 2]))).toBe(
      `Play Morgan's and Pip's recordings to check. If any are very quiet but someone does speak in them, make those louder.${again}`,
    );
    expect(advice(files(0, [null, 1, 3]))).toBe(
      `Play the recordings to check. If one is very quiet but someone does speak in it, make it louder.${again}`,
    );
    expect(advice(files(0, ["Morgan", 1, 1], [null, 1, 2]))).toBe(
      `Play the recordings to check. If any are very quiet but someone does speak in them, make those louder.${again}`,
    );
    expect(advice(files(0, ["Morgan", 1, 1]))).toBe(
      "Play the file to check. If someone does speak in it, make it louder, then delete this session and upload the file again. Libby will transcribe it again.",
    );
  });

  it("says that uploading again uses a free trial session, another only if this one has one", () => {
    for (const [silent, what] of [
      [files(1, ["Morgan", 1, 1]), "everything"],
      [files(0, ["Morgan", 2, 2]), "everything"],
      [files(0, ["Morgan", 1, 1]), "it"],
    ] as const) {
      for (const tookTrialSlot of [true, false]) {
        const advised = silentRecordingsAdvice({ ...silent, tookTrialSlot }, { onTrial: true });
        expect(advised.split(". ").at(-1)).toBe(
          `Libby will transcribe ${what} again, which uses ${tookTrialSlot ? "another" : "a"} free trial session.`,
        );
      }
    }
  });
});
