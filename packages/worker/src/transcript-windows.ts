// Splitting a transcript formatted for inference (formatTranscriptForInference)
// into parts on its minute markers, and picking short stretches of it.

import { formatElapsed, parseElapsed } from "@rainbot/db";
import { estimateTokens } from "./context-budget.ts";

// One minute of the transcript: its "[h:mm:ss]" marker and the lines after it.
export interface MinuteBlock {
  seconds: number;
  text: string;
}

export interface ParsedTranscript {
  // Everything before the first marker: the cast legend and the "Transcript:"
  // heading. Every part repeats it, so each part knows who is who.
  header: string;
  blocks: MinuteBlock[];
}

const MARKER = /^\[(\d+:[0-5]\d:[0-5]\d)\]$/;

export function parseTranscript(transcript: string): ParsedTranscript {
  const lines = transcript.split("\n");
  const first = lines.findIndex((line) => MARKER.test(line.trim()));
  if (first < 0)
    return {
      header: "",
      blocks: transcript.trim() ? [{ seconds: 0, text: transcript.trimEnd() }] : [],
    };
  const header = lines.slice(0, first).join("\n");
  const blocks: MinuteBlock[] = [];
  for (const line of lines.slice(first)) {
    const marker = MARKER.exec(line.trim());
    if (marker) {
      blocks.push({ seconds: parseElapsed(marker[1]) ?? 0, text: line });
    } else if (line.trim()) {
      blocks[blocks.length - 1].text += `\n${line}`;
    }
  }
  return { header: header ? `${header}\n` : "", blocks };
}

export interface TranscriptPart {
  // The part's text: the header, then its minutes.
  text: string;
  // Where the part starts, overlap included, and where its own minutes start:
  // the minutes before `from` repeat the end of the previous part.
  start: string;
  from: string;
  // The marker of the part's last minute.
  end: string;
}

function label(index: number, list: MinuteBlock[]): string {
  return formatElapsed(list[index]?.seconds ?? 0);
}

// The least room a part leaves for minutes, however long the header.
const MIN_ROOM_TOKENS = 500;

// A minute too long for a window on its own (a long uninterrupted monologue,
// or an old whole-track transcript) is cut between lines, each piece under
// the same marker.
function fitBlocks(blocks: MinuteBlock[], windowTokens: number): MinuteBlock[] {
  return blocks.flatMap((block) => {
    if (estimateTokens(block.text) <= windowTokens) return [block];
    const [marker, ...lines] = block.text.split("\n");
    const pieces: MinuteBlock[] = [];
    let current: string[] = [];
    for (const line of lines) {
      const next = [marker, ...current, line].join("\n");
      if (current.length && estimateTokens(next) > windowTokens) {
        pieces.push({ seconds: block.seconds, text: [marker, ...current].join("\n") });
        current = [];
      }
      current.push(line);
    }
    if (current.length)
      pieces.push({ seconds: block.seconds, text: [marker, ...current].join("\n") });
    return pieces;
  });
}

// Splits a transcript into parts of at most `windowTokens` tokens each, the
// header that tops every part included, cutting only at minute markers. Each part
// after the first starts `overlapMinutes` before the previous one ended, so a
// scene cut at the boundary is read whole once. A transcript that fits is
// returned as one part, unchanged.
export function splitTranscript(
  transcript: string,
  windowTokens: number,
  overlapMinutes = 3,
): TranscriptPart[] {
  const { header, blocks: raw } = parseTranscript(transcript);
  // Every part carries the header; the rest of the window is for minutes.
  const room = Math.max(MIN_ROOM_TOKENS, windowTokens - estimateTokens(header));
  if (!raw.length || estimateTokens(transcript) <= windowTokens) {
    return [
      {
        text: transcript,
        start: label(0, raw),
        from: label(0, raw),
        end: label(raw.length - 1, raw),
      },
    ];
  }
  const blocks = fitBlocks(raw, room);

  const parts: TranscriptPart[] = [];
  // `own` is the first block that belongs to this part; `start` reaches back
  // into the previous part for the overlap.
  let own = 0;
  while (own < blocks.length) {
    let start = own;
    if (parts.length) {
      const boundary = blocks[own].seconds;
      while (
        start > 0 &&
        boundary - blocks[start - 1].seconds <= overlapMinutes * 60 &&
        // The overlap never takes more than a third of the window.
        estimateTokens(
          blocks
            .slice(start - 1, own)
            .map((b) => b.text)
            .join("\n"),
        ) <=
          room / 3
      ) {
        start--;
      }
    }
    let end = own;
    let tokens = estimateTokens(
      blocks
        .slice(start, own + 1)
        .map((b) => b.text)
        .join("\n"),
    );
    while (end + 1 < blocks.length) {
      const next = tokens + estimateTokens(`\n${blocks[end + 1].text}`);
      if (next > room) break;
      tokens = next;
      end++;
    }
    parts.push({
      text: `${header}${blocks
        .slice(start, end + 1)
        .map((b) => b.text)
        .join("\n")}\n`,
      start: label(start, blocks),
      from: label(own, blocks),
      end: label(end, blocks),
    });
    own = end + 1;
  }
  return parts;
}

// Short stretches of the transcript around the given times: each time's
// minute with `radiusMinutes` on either side, joined where they touch, under
// the header. Times are dropped evenly across the session, and the radius
// narrows, until the excerpts fit `budgetTokens`. Empty when nothing fits.
export function transcriptExcerpts(
  transcript: string,
  times: (string | null)[],
  budgetTokens: number,
  radiusMinutes = 1,
): string {
  const { header, blocks } = parseTranscript(transcript);
  const seconds = [
    ...new Set(times.map((at) => parseElapsed(at)).filter((s): s is number => s !== null)),
  ].toSorted((a, b) => a - b);
  if (!blocks.length || !seconds.length || budgetTokens <= 0) return "";

  const render = (picked: number[], radius: number): string => {
    const keep = new Set<number>();
    for (const at of picked) {
      // The block holding this time: the last marker at or before it.
      let index = blocks.findLastIndex((block) => block.seconds <= at);
      if (index < 0) index = 0;
      for (let i = index; i >= 0 && blocks[index].seconds - blocks[i].seconds <= radius * 60; i--) {
        keep.add(i);
      }
      for (
        let i = index;
        i < blocks.length && blocks[i].seconds - blocks[index].seconds <= radius * 60;
        i++
      ) {
        keep.add(i);
      }
    }
    const out: string[] = [];
    let previous = -2;
    for (const index of [...keep].toSorted((a, b) => a - b)) {
      if (previous >= 0 && index !== previous + 1) out.push("[…]");
      out.push(blocks[index].text);
      previous = index;
    }
    return out.join("\n");
  };

  for (let radius = radiusMinutes; radius >= 0; radius--) {
    for (let count = seconds.length; count > 0; count = Math.floor(count * 0.75)) {
      const step = seconds.length / count;
      const picked = Array.from({ length: count }, (_, i) => seconds[Math.floor(i * step)]);
      const body = render(picked, radius);
      if (estimateTokens(header) + estimateTokens(body) <= budgetTokens) {
        return `${header}${body}\n`;
      }
    }
  }
  return "";
}
