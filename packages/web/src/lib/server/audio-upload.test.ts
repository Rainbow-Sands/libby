import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { beforeEach, expect, it, vi } from "vitest";

const uploadStream = vi.hoisted(() => vi.fn());
vi.mock("@rainbot/storage", () => ({ getAudioStorage: () => ({ uploadStream }) }));

const { multipartParts, streamToAudioBucket } = await import("./audio-upload.ts");

beforeEach(() => vi.clearAllMocks());

// A browser reads no answer before it has sent everything.
it("reads past the rest of a file it refuses", async () => {
  const text = Buffer.from("The party met at the inn. ".repeat(4096));
  const source = Readable.from(Array.from({ length: 50 }, () => text));
  expect(await streamToAudioBucket("key", source, "audio/mpeg")).toBe("unreadable");
  await finished(source, { signal: AbortSignal.timeout(2_000) });
  expect(uploadStream).not.toHaveBeenCalled();
});

it.each(["Grüße aus Köln.wav", "第一回.m4a", 'The "Bell" 100%.ogg'])(
  "reads a file name as it was: %s",
  async (name) => {
    const form = new FormData();
    form.append("audio", new File(["sound"], name));
    const names: string[] = [];
    for await (const part of multipartParts(
      new Request("http://localhost/", { method: "POST", body: form }),
    )) {
      if (part.kind === "file") names.push(part.filename);
    }
    expect(names).toEqual([name]);
  },
);
