import { describe, expect, test, it } from "vitest";
import { describeGaps, partialTranscriptNote, keptTextNotes } from "./transcript-gaps.ts";

describe("partial transcript notice", () => {
  test("says Libby couldn't transcribe the missing clips", () => {
    expect(partialTranscriptNote({ clips: 3, seconds: 250, unknownLength: 0 })).toBe(
      "Libby couldn't transcribe 3 clips (about 4 minutes), so the transcript and recap may miss what was said then.",
    );
  });

  test("describes the gap length when it is known, partly known or unknown", () => {
    expect(describeGaps({ clips: 1, seconds: 20, unknownLength: 0 })).toBe(
      "1 clip (under a minute)",
    );
    expect(describeGaps({ clips: 2, seconds: 60, unknownLength: 1 })).toBe(
      "2 clips (at least 1 minute)",
    );
    expect(describeGaps({ clips: 2, seconds: 0, unknownLength: 2 })).toBe("2 clips");
  });
});

it("tells admins how many clips kept their earlier text", () => {
  expect(keptTextNotes({ failed: 1, silent: 0 })[0]).toBe(
    "Libby couldn't transcribe 1 clip again, so it keeps the text from an earlier transcription. The saved audio may be gone; the worker log has its error.",
  );
  expect(keptTextNotes({ failed: 3, silent: 0 })[0]).toBe(
    "Libby couldn't transcribe 3 clips again, so they keep the text from an earlier transcription. The saved audio may be gone; the worker log has their errors.",
  );
});

const silentNote = (kept: string) =>
  `The transcription service answered, but Libby heard no speech in any clip she sent again, so ${kept} the text from an earlier transcription. Check that the transcription provider and model work (Test connection), then regenerate the transcript.`;

it("says when the service answered but heard nothing", () => {
  expect(keptTextNotes({ failed: 0, silent: 1 })).toEqual([silentNote("1 clip keeps")]);
  expect(keptTextNotes({ failed: 1, silent: 5 })).toEqual([
    expect.stringContaining("couldn't transcribe 1 clip again"),
    silentNote("5 clips keep"),
  ]);
  expect(keptTextNotes({ failed: 0, silent: 0 })).toEqual([]);
});
