import { expect, it, vi } from "vitest";
import type { SessionDetail } from "@rainbot/db";

const loadTranscriptArtifact = vi.hoisted(() => vi.fn());
const leftOut = vi.hoisted(() => ({ clips: [] as string[] }));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  getLeftOutClips: vi.fn(async ([id]: string[]) => new Map([[id, new Set(leftOut.clips)]])),
}));
vi.mock("@rainbot/storage", () => ({ loadTranscriptArtifact }));

const { sessionTranscriptLines } = await import("./transcript-lines.ts");

const session = (sha256: string) => ({
  id: "room-1",
  transcriptArtifact: { id: "artifact-1", sha256 } as SessionDetail["transcriptArtifact"],
});
const transcript = (...texts: string[]) => ({
  segments: texts.map((text, index) => ({
    segmentId: `clip-${index}`,
    timestamp: `2026-12-01T20:00:0${index}.000Z`,
    userId: "guest:Mae",
    username: "Mae",
    text,
    noSpeechProb: 0,
    whisper: null,
  })),
});
const texts = async (sha256: string) =>
  (await sessionTranscriptLines(session(sha256))).lines.map((line) => line.text);

it("reads a finished transcript once, and again when it was written anew", async () => {
  loadTranscriptArtifact.mockResolvedValue(transcript("Kept.", "Left out."));
  expect(await texts("a".repeat(64))).toEqual(["Kept.", "Left out."]);
  expect(await texts("a".repeat(64))).toEqual(["Kept.", "Left out."]);
  expect(loadTranscriptArtifact).toHaveBeenCalledTimes(1);

  // Its run went back for new names: the same row, with another file.
  loadTranscriptArtifact.mockResolvedValue(transcript("Kept."));
  expect(await texts("b".repeat(64))).toEqual(["Kept."]);
});

it("hides a voice left out at once and shows it again at once, from the same file", async () => {
  loadTranscriptArtifact.mockClear().mockResolvedValue(transcript("Left out.", "Kept."));
  const file = "c".repeat(64);
  expect(await texts(file)).toEqual(["Left out.", "Kept."]);
  leftOut.clips = ["clip-0"];
  expect(await texts(file)).toEqual(["Kept."]);
  expect((await sessionTranscriptLines(session(file))).origin).toBe("2026-12-01T20:00:00.000Z");
  leftOut.clips = [];
  expect(await texts(file)).toEqual(["Left out.", "Kept."]);
  expect(loadTranscriptArtifact).toHaveBeenCalledTimes(1);
});
