import { open } from "node:fs/promises";

// Opus always counts its granule positions in 48 kHz samples.
export const OPUS_RATE = 48_000;
// The longest an Ogg page can be (27-byte header, 255 lacing values, 255 x
// 255 bytes of data): the last page starts within this many bytes of the end.
const MAX_PAGE_BYTES = 27 + 255 + 255 * 255;
const CAPTURE = Buffer.from("OggS");

// Ogg's page checksum: CRC-32 with polynomial 0x04c11db7, unreflected, over
// the whole page with its checksum field read as zero.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let crc = n << 24;
  for (let bit = 0; bit < 8; bit++) {
    crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
});

export function oggCrc(page: Buffer): number {
  let crc = 0;
  for (let at = 0; at < page.length; at++) {
    const byte = at >= 22 && at < 26 ? 0 : page[at]!;
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  }
  return crc;
}

// The Ogg page starting at `at`, when one whole page with a matching
// checksum is there; null for bytes that only look like a page's start.
function pageAt(buffer: Buffer, at: number): Buffer | null {
  if (at + 27 > buffer.length || buffer[at + 4] !== 0) return null;
  const segments = buffer[at + 26]!;
  if (at + 27 + segments > buffer.length) return null;
  let length = 27 + segments;
  for (let n = 0; n < segments; n++) length += buffer[at + 27 + n]!;
  if (at + length > buffer.length) return null;
  const page = buffer.subarray(at, at + length);
  return oggCrc(page) === page.readUInt32LE(22) ? page : null;
}

// Every whole page of an Ogg file with a matching checksum, in order, whatever
// damage lies between them.
export function* oggPages(file: Buffer): Generator<Buffer> {
  let at = file.indexOf(CAPTURE);
  while (at >= 0) {
    const page = pageAt(file, at);
    if (page) yield page;
    at = file.indexOf(CAPTURE, at + (page?.length ?? 1));
  }
}

// The length in seconds of an Ogg Opus file (Discord's clips, the clips
// speaker detection cuts), read from its last page's granule position less
// the pre-skip in its OpusHead, without decoding it. Pages are trusted only
// when their checksum matches. Null for any other
// format or a file it can't make sense of: the caller then treats the length
// as unknown.
export async function oggOpusSeconds(file: string): Promise<number | null> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(Math.min(size, 512));
    await handle.read(head, 0, head.length, 0);
    const preSkip = opusPreSkip(head);
    if (preSkip === null) return null;
    const tailLength = Math.min(size, MAX_PAGE_BYTES);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, size - tailLength);
    const granule = lastGranule(tail);
    if (granule === null) return null;
    return Math.max(0, Number(granule - BigInt(preSkip)) / OPUS_RATE);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

// The pre-skip of an Ogg Opus stream, from the OpusHead packet on its first
// page; null when the file is not Ogg Opus.
export function opusPreSkip(head: Buffer): number | null {
  if (!head.subarray(0, 4).equals(CAPTURE)) return null;
  const page = pageAt(head, 0);
  if (!page) return null;
  const packetStart = 27 + page[26]!;
  if (page.length < packetStart + 12) return null;
  if (page.toString("latin1", packetStart, packetStart + 8) !== "OpusHead") return null;
  return page.readUInt16LE(packetStart + 10);
}

// The granule position of the last whole, checksummed page that ends a
// packet (a page whose granule is -1 ends none), searching back from the end.
// The checksum keeps "OggS" bytes inside audio data from passing for a page.
function lastGranule(tail: Buffer): bigint | null {
  let at = tail.lastIndexOf(CAPTURE);
  while (at >= 0) {
    if (pageAt(tail, at)) {
      const granule = tail.readBigInt64LE(at + 6);
      if (granule >= 0n) return granule;
    }
    // A negative offset would search from the end again.
    if (at === 0) break;
    at = tail.lastIndexOf(CAPTURE, at - 1);
  }
  return null;
}
