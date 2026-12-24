import { render } from "svelte/server";
import type { RecorderProblemState } from "@rainbot/db";
import { expect, it, vi } from "vitest";
import { NO_OUTAGES } from "$lib/server/session-problems";

vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/state", () => ({
  page: { url: new URL("http://localhost/admin/failures"), data: {} },
}));

const { default: Page } = await import("./+page.svelte");

function shown(state: RecorderProblemState | null): string {
  const { body } = render(Page, {
    props: {
      form: null,
      data: {
        view: "open",
        counts: { open: 1, handled: 0, all: 1 },
        problems: [],
        outages: NO_OUTAGES,
        storage: null,
        recordingsFolder: state && {
          kind: "recordings-folder",
          state,
          since: new Date("2026-12-22T18:00:00Z"),
          checkedAt: new Date("2026-12-23T18:00:00Z"),
        },
        uploads: [],
        uploadsError: null,
        audioWarnings: [],
        recordingStallMinutes: 30,
      } as never,
    },
  });
  return body
    .replace(/<!--.*?-->/gs, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ");
}

it.each([
  [
    "none",
    "Libby can't save audio, so no campaign can record. Neither RECORDINGS_DIR nor her fallback folder can take files. Check that the disk is mounted, writable and not full.",
  ],
  [
    "none-waiting",
    "Libby can't save audio for new recordings: neither RECORDINGS_DIR nor her fallback folder can take more. Don't replace her container while this entry is here: audio in her fallback folder that isn't uploaded yet would be lost. Check that the disk is mounted, writable and not full.",
  ],
  [
    "unread",
    "Libby can save audio in RECORDINGS_DIR again, but she can't read her fallback folder, so she can't tell if any audio there still needs uploading. Don't replace her container while this entry is here, or any audio there could be lost. Check that the folder is there and readable.",
  ],
  [
    "fallback",
    "Libby can't save every new recording in RECORDINGS_DIR right now, so she's using her fallback folder. Don't replace her container while this entry is here: audio in that folder that isn't uploaded yet would be lost. Check that the disk is mounted and has at least 200 MB free, and that Libby can write to RECORDINGS_DIR and every folder in it. She'll go back to RECORDINGS_DIR by herself once that's fixed.",
  ],
  [
    "waiting",
    "Libby can save audio in RECORDINGS_DIR again, but some audio in her fallback folder isn't uploaded yet. Don't replace her container while this entry is here, or that audio would be lost. She'll keep trying to upload it, and this entry goes away once she has.",
  ],
] as const)("says what is wrong with the recordings folder: %s", (state, words) => {
  const text = shown(state);
  expect(text).toContain(`Recordings folder ${words} Since `);
  expect(text).toMatch(/Since [^.]*Dec 22.*\. Last checked [^.]*Dec 23.*\./);
  expect(text).not.toContain("Mark handled");
  expect(text).not.toContain("Nothing needs a look.");
});

it("says nothing about a folder that works", () => {
  expect(shown(null)).not.toContain("Recordings folder");
});
