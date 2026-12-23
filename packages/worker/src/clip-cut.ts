import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { OPUS_RATE, oggCrc, oggPages, opusPreSkip } from "./clip-length.ts";

// A recorded clip runs up to about 220ms behind the real clock (the recorder
// only fills pauses once it lags by 200ms, OpusGapFiller), and a cut falls
// between two packets, so audio this close to one may have been said after it.
const CUT_MARGIN_SECONDS = 0.35;
// The recorder's encoder makes packets of 20ms (libopus's default).
const PACKET_SAMPLES = 0.02 * OPUS_RATE;
// As in the recorder: an Ogg Opus file smaller than this holds no audio.
const MIN_CLIP_BYTES = 1024;
const END_OF_STREAM = 4;

// Drops everything said later than `seconds` into a recorded clip, without
// encoding it again, and says what is left: some audio ("cut"), "nothing", or
// that no audio before the cut can be read ("unreadable"). Only then may the
// file go. A clip shorter than that keeps all its audio.
//
// It works on the Ogg pages themselves, not with ffmpeg, because clips can be
// damaged (a power loss, a failing disk): ffmpeg counts the time from the first
// page it can read, so it would keep audio from after the stop, and it gives up
// at the first 64 KB without a page. Here every page whose checksum matches is
// kept, at the time it says. The file is replaced only by a whole new one that
// is on the disk; when that fails, this throws and the clip is as it was.
export async function truncateClip(
  file: string,
  seconds: number,
): Promise<"cut" | "nothing" | "unreadable"> {
  const end = Math.floor((seconds - CUT_MARGIN_SECONDS) * OPUS_RATE);
  if (end < PACKET_SAMPLES) return "nothing";
  const clip = await readFile(file);
  const preSkip = opusPreSkip(clip);
  if (preSkip === null) return "unreadable";

  const kept: Buffer[] = [];
  let hasAudio = false;
  for (const page of oggPages(clip)) {
    const granule = Number(page.readBigInt64LE(6));
    // Holds only a piece of a packet, so it says no time. The recorder makes none.
    if (granule < 0) continue;
    // The stream's headers.
    if (granule === 0) {
      kept.push(page);
      continue;
    }
    const over = Math.max(0, Math.ceil((granule - preSkip - end) / PACKET_SAMPLES));
    const left = over ? withoutLastPackets(page, over) : page;
    if (!left) continue;
    kept.push(left);
    hasAudio = true;
  }
  if (!hasAudio) return "unreadable";

  kept.push(finalPage(kept.pop()!));
  const cut = Buffer.concat(kept);
  if (cut.length <= MIN_CLIP_BYTES) return "nothing";
  const temporary = path.format({ ...path.parse(file), base: "", ext: ".cut" });
  try {
    await writeFile(temporary, cut, { flush: true });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return "cut";
}

// The page without its last `count` packets, or null when it has no others.
function withoutLastPackets(page: Buffer, count: number): Buffer | null {
  const lacing = page.subarray(27, 27 + page[26]!);
  // Where each packet ends in the lacing values: at one below 255.
  const ends = [...lacing.keys()].filter((at) => lacing[at]! < 255);
  if (count >= ends.length) return null;
  const segments = ends[ends.length - count - 1]! + 1;
  const start = 27 + lacing.length;
  const length = lacing.subarray(0, segments).reduce((sum, value) => sum + value, 0);
  const header = Buffer.from(page.subarray(0, 27 + segments));
  header[26] = segments;
  header.writeBigInt64LE(page.readBigInt64LE(6) - BigInt(count * PACKET_SAMPLES), 6);
  return withChecksum(Buffer.concat([header, page.subarray(start, start + length)]));
}

function finalPage(page: Buffer): Buffer {
  const last = Buffer.from(page);
  last[5]! |= END_OF_STREAM;
  return withChecksum(last);
}

function withChecksum(page: Buffer): Buffer {
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}
