import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { oggCrc, oggOpusSeconds } from "./clip-length.ts";

const directory = mkdtempSync(path.join(tmpdir(), "libby-clip-length-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// One Ogg page holding one packet, with its checksum.
function oggPage(granule: bigint, packet: Buffer, sequence: number): Buffer {
  const header = Buffer.alloc(27);
  header.write("OggS", 0, "latin1");
  header[4] = 0;
  header[5] = sequence === 0 ? 2 : 0;
  header.writeBigInt64LE(granule, 6);
  header.writeUInt32LE(1, 14);
  header.writeUInt32LE(sequence, 18);
  header[26] = 1;
  const page = Buffer.concat([header, Buffer.from([packet.length]), packet]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

function opusHead(preSkip: number): Buffer {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(48_000, 12);
  return head;
}

function file(name: string, contents: Buffer): string {
  const target = path.join(directory, name);
  writeFileSync(target, contents);
  return target;
}

test("reads an Ogg Opus clip's length from its last page, less the pre-skip", async () => {
  const clip = file(
    "clip.ogg",
    Buffer.concat([
      oggPage(0n, opusHead(312), 0),
      oggPage(0n, Buffer.from("OpusTags"), 1),
      oggPage(48_000n * 5n, Buffer.alloc(100, 7), 2),
      oggPage(48_000n * 12n + 312n, Buffer.alloc(100, 7), 3),
    ]),
  );
  expect(await oggOpusSeconds(clip)).toBe(12);
});

test("skips a last page that ends no packet", async () => {
  const clip = file(
    "continued.ogg",
    Buffer.concat([
      oggPage(0n, opusHead(0), 0),
      oggPage(48_000n * 3n, Buffer.alloc(50, 1), 1),
      oggPage(-1n, Buffer.alloc(50, 1), 2),
    ]),
  );
  expect(await oggOpusSeconds(clip)).toBe(3);
});

test("ignores page-like bytes inside the audio after the last real page", async () => {
  // "OggS" then a zero byte and a huge "granule", as audio data might hold.
  const fake = Buffer.alloc(40, 0);
  fake.write("OggS", 0, "latin1");
  fake.writeBigInt64LE(48_000n * 9999n, 6);
  const clip = file(
    "lookalike.ogg",
    Buffer.concat([
      oggPage(0n, opusHead(0), 0),
      oggPage(48_000n * 4n, Buffer.alloc(30, 2), 1),
      fake,
    ]),
  );
  expect(await oggOpusSeconds(clip)).toBe(4);
});

test("doesn't trust a page whose checksum is wrong", async () => {
  const last = oggPage(48_000n * 8n, Buffer.alloc(30, 2), 1);
  last[40] = 99;
  const clip = file(
    "corrupt.ogg",
    Buffer.concat([
      oggPage(0n, opusHead(0), 0),
      oggPage(48_000n * 2n, Buffer.alloc(30, 2), 1),
      last,
    ]),
  );
  expect(await oggOpusSeconds(clip)).toBe(2);
});

test("doesn't guess at other formats or broken files", async () => {
  expect(await oggOpusSeconds(file("track.mp3", Buffer.from("ID3 not ogg at all")))).toBeNull();
  const vorbis = Buffer.from("\x01vorbis and more bytes here", "latin1");
  expect(
    await oggOpusSeconds(file("track.ogg", Buffer.concat([oggPage(0n, vorbis, 0)]))),
  ).toBeNull();
  expect(await oggOpusSeconds(file("empty.ogg", Buffer.alloc(0)))).toBeNull();
  expect(await oggOpusSeconds(path.join(directory, "missing.ogg"))).toBeNull();
});
