import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { OPUS_RATE, oggCrc, oggPages, opusPreSkip } from "./clip-length.ts";

// A recorded clip runs up to about 220ms behind the real clock (the recorder
// only fills pauses once it lags by 200ms, OpusGapFiller), and a cut falls
// between two packets, so audio this close to one may have been said after it.
const CUT_MARGIN_SECONDS = 0.35;
// The recorder's encoder makes packets of 20ms (libopus's default).
const PACKET_SAMPLES = 0.02 * OPUS_RATE;
// What its encoder skips at the start, for when the page saying so is damaged.
const PRE_SKIP = 312;
// A stream with this many times the audio of the first page's is the clip's.
const STRAY_RATIO = 2;
// As in the recorder: an Ogg Opus file smaller than this holds no audio.
const MIN_CLIP_BYTES = 1024;
// In an Ogg page's header: its flags at 5, and its stream's serial number.
const START_OF_STREAM = 2;
const END_OF_STREAM = 4;
const SERIAL_AT = 14;

// Drops everything said later than `seconds` into a recorded clip, without
// encoding it again, and says what is left: some audio ("cut"), "nothing", or
// that not one page of audio before the cut can be read ("unreadable"). A clip
// shorter than that keeps all its audio.
//
// It works on the Ogg pages themselves, not with ffmpeg, because clips can be
// damaged (a power loss, a failing disk): ffmpeg counts the time from the first
// page it can read, so it would keep audio from after the stop, and it gives up
// at the first 64 KB without a page. Here every page whose checksum matches is
// kept, at the time it says, behind new header pages, since a clip can't be
// opened when either of its own is damaged. The file is replaced only by a whole new one that
// is on the disk; when that fails, this throws and the clip is as it was.
//
// Pages of another recording may be in the file, and no rule can always tell
// which are the clip's own. What isn't taken for them is written to
// `leftOutDir`, one file per recording and cut at the same time, before the
// clip is touched. So nothing readable from before the cut is ever lost, except
// that a clip of MIN_CLIP_BYTES or less counts as no audio ("nothing"), and
// nothing from after it is kept anywhere. When that can't be written, this
// throws too.
export async function truncateClip(
  file: string,
  seconds: number,
  leftOutDir: string,
): Promise<"cut" | "nothing" | "unreadable"> {
  const end = Math.floor((seconds - CUT_MARGIN_SECONDS) * OPUS_RATE);
  if (end < PACKET_SAMPLES) return "nothing";
  const clip = await readFile(file);
  const preSkip = opusPreSkip(clip);

  // Each stream's pages of audio from before the cut.
  const streams = new Map<number, Buffer[]>();
  for (const page of oggPages(clip)) {
    // Not the headers (0), nor a page with only a piece of a packet (-1), which
    // says no time and which the recorder never makes.
    if (granuleOf(page) <= 0) continue;
    const over = Math.max(
      0,
      Math.ceil((granuleOf(page) - (preSkip ?? PRE_SKIP) - end) / PACKET_SAMPLES),
    );
    const left = over ? withoutLastPackets(page, over) : page;
    if (!left) continue;
    const serial = page.readUInt32LE(SERIAL_AT);
    const pages = streams.get(serial);
    if (pages) pages.push(left);
    else streams.set(serial, [left]);
  }
  const own = serialOf(streams, preSkip === null ? null : clip.readUInt32LE(SERIAL_AT));
  if (own === null) return "unreadable";

  for (const [serial, pages] of streams) {
    if (serial === own) continue;
    await mkdir(leftOutDir, { recursive: true });
    const { name, ext } = path.parse(file);
    const leftOut = path.join(leftOutDir, `${name}-${serial}${ext}`);
    await writeFile(leftOut, clipOf(serial, pages, preSkip ?? PRE_SKIP), { flush: true });
    console.error(
      `[clips] ${file} holds audio of two recordings; kept what may not be the clip's own in ${leftOut}`,
    );
  }

  const cut = clipOf(own, streams.get(own)!, preSkip ?? PRE_SKIP);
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

// A whole Ogg Opus file of one stream's pages of audio.
function clipOf(serial: number, pages: Buffer[], preSkip: number): Buffer {
  return Buffer.concat([
    ...headerPages(serial, preSkip),
    ...pages.slice(0, -1),
    finalPage(pages.at(-1)!),
  ]);
}

function granuleOf(page: Buffer): number {
  return Number(page.readBigInt64LE(6));
}

// Which stream is this clip's, going by the audio from before the cut: a
// damaged disk can leave pages of another recording in it. It is the one the
// first page names. Only when that page can't be read, or its stream has no
// audio there, or must be a stray itself because another has far more, is it
// the one with the most.
function serialOf(streams: Map<number, Buffer[]>, first: number | null): number | null {
  const [most] = [...streams].toSorted(([, a], [, b]) => b.length - a.length);
  if (!most) return null;
  const named = first === null ? 0 : (streams.get(first)?.length ?? 0);
  return named * STRAY_RATIO >= most[1].length ? first : most[0];
}

// The two header pages of a stream, as the recorder's encoder writes them.
function headerPages(serial: number, preSkip: number): Buffer[] {
  const head = Buffer.alloc(19);
  head.write("OpusHead", "latin1");
  head[8] = 1; // version
  head[9] = 2; // channels
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(OPUS_RATE, 12);
  // The encoder's name, and no tags.
  const tags = Buffer.from("OpusTags\x05\0\0\0Libby\0\0\0\0", "latin1");
  return [head, tags].map((packet, sequence) => {
    const header = Buffer.alloc(28);
    header.write("OggS", "latin1");
    header[5] = sequence === 0 ? START_OF_STREAM : 0;
    header.writeUInt32LE(serial, SERIAL_AT);
    header.writeUInt32LE(sequence, 18);
    header[26] = 1;
    header[27] = packet.length;
    return withChecksum(Buffer.concat([header, packet]));
  });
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
