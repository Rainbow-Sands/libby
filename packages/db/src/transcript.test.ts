import { describe, expect, it } from "vitest";
import {
  castLegendLines,
  characterCast,
  formatTranscriptForInference,
  elapsedSeconds,
  pageTranscriptLines,
  withoutClips,
  parseTranscript,
  searchTranscriptLines,
  transcriptLineKey,
  transcriptTimeline,
  transcriptLineStats,
  transcriptLines,
  transcriptTableStats,
  type Transcript,
  type TranscriptLine,
  type TranscriptSegment,
} from "./transcript.ts";

function makeSegment(overrides: Partial<TranscriptSegment>): TranscriptSegment {
  return {
    segmentId: "0000",
    timestamp: "2026-01-01T00:00:00.000Z",
    userId: "user-1",
    username: "Alice",
    text: "fallback text",
    noSpeechProb: 0.1,
    whisper: null,
    ...overrides,
  };
}

function transcriptOf(...segments: TranscriptSegment[]): Transcript {
  return { version: 1, segments };
}

describe("transcriptLines", () => {
  it("orders utterances by when they were said, across clips", () => {
    // Alice's clip stays open while Bob answers in the middle of it.
    const alice = makeSegment({
      segmentId: "a",
      userId: "user-a",
      username: "Alice",
      timestamp: "2026-01-01T00:00:00.000Z",
      whisper: {
        segments: [
          { start: 0, text: " A ", no_speech_prob: 0.1 },
          { start: 5, text: "C", no_speech_prob: 0.1 },
        ],
      },
    });
    const bob = makeSegment({
      segmentId: "b",
      userId: "user-b",
      username: "Bob",
      timestamp: "2026-01-01T00:00:03.000Z",
      whisper: { segments: [{ start: 0, text: "B", no_speech_prob: 0.1 }] },
    });

    const result = transcriptLines(
      [alice, bob],
      [{ userId: "user-a", username: "Alice", characterName: "Thorin" }],
    );

    expect(result.map((line) => [line.speaker, line.text, line.timestamp])).toEqual([
      ["Alice", "A", "2026-01-01T00:00:00.000Z"],
      ["Bob", "B", "2026-01-01T00:00:03.000Z"],
      ["Alice", "C", "2026-01-01T00:00:05.000Z"],
    ]);
    expect(result[0]).toMatchObject({ id: "a:0000", characterName: "Thorin" });
    expect(result[1].characterName).toBeNull();
  });

  it("falls back to the whole clip and drops empty text", () => {
    const whole = makeSegment({ segmentId: "a", text: " whole clip " });
    const empty = makeSegment({
      segmentId: "b",
      whisper: { segments: [{ start: 0, text: "  ", no_speech_prob: 0.1 }] },
    });

    expect(transcriptLines([whole, empty], []).map((line) => line.text)).toEqual(["whole clip"]);
  });

  it("counts turns and speakers, keeping same-named users apart", () => {
    const first = makeSegment({ segmentId: "a", userId: "user-a", username: "Player" });
    const second = makeSegment({
      segmentId: "b",
      userId: "user-b",
      username: "Player",
      timestamp: "2026-01-01T00:00:01.000Z",
    });
    const third = makeSegment({
      segmentId: "c",
      userId: "user-b",
      username: "Player",
      timestamp: "2026-01-01T00:00:02.000Z",
    });

    expect(transcriptLineStats(transcriptLines([first, second, third], []))).toEqual({
      turns: 2,
      speakers: [
        { userId: "user-a", speaker: "Player" },
        { userId: "user-b", speaker: "Player" },
      ],
    });
  });
});

const texts = (page: { lines: TranscriptLine[] }) => page.lines.map((line) => line.text);

describe("pageTranscriptLines", () => {
  // One line every 10 seconds, two speakers taking turns.
  const lines: TranscriptLine[] = Array.from({ length: 10 }, (_, index) => ({
    id: `s${index}:0000`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index * 10)).toISOString(),
    userId: `user-${index % 2}`,
    speaker: "Alice",
    characterName: null,
    text: `line ${index}`,
  }));

  it("pages from the start and from the end", () => {
    expect(pageTranscriptLines(lines, {}, 3)).toMatchObject({ hasBefore: false, hasAfter: true });
    expect(texts(pageTranscriptLines(lines, {}, 3))).toEqual(["line 0", "line 1", "line 2"]);
    const end = pageTranscriptLines(lines, { end: true }, 3);
    expect(texts(end)).toEqual(["line 7", "line 8", "line 9"]);
    expect(end).toMatchObject({ hasBefore: true, hasAfter: false });
  });

  it("pages before and after a line's key", () => {
    const key = transcriptLineKey(lines[5]);
    expect(texts(pageTranscriptLines(lines, { before: key }, 3))).toEqual([
      "line 2",
      "line 3",
      "line 4",
    ]);
    expect(texts(pageTranscriptLines(lines, { after: key }, 3))).toEqual([
      "line 6",
      "line 7",
      "line 8",
    ]);
    expect(pageTranscriptLines(lines, { before: transcriptLineKey(lines[1]) }, 3)).toMatchObject({
      hasBefore: false,
      hasAfter: true,
    });
  });

  it("starts a window at the beginning of a speaker's turn", () => {
    const turns = lines.map((line, index) => ({
      ...line,
      userId: index < 5 ? "user-1" : "user-2",
    }));
    const end = pageTranscriptLines(turns, { end: true }, 7);
    expect(texts(end)[0]).toBe("line 0");
    expect(end).toMatchObject({ hasBefore: false, hasAfter: false });
    expect(texts(pageTranscriptLines(turns, { before: transcriptLineKey(turns[5]) }, 2))).toEqual([
      "line 0",
      "line 1",
      "line 2",
      "line 3",
      "line 4",
    ]);
  });

  it("opens around a cited moment with some context before it", () => {
    // 47 seconds in falls within line 4 (40s).
    const page = pageTranscriptLines(lines, { atSeconds: 47 }, 4);
    expect(texts(page)).toEqual(["line 3", "line 4", "line 5", "line 6"]);
    expect(page).toMatchObject({ hasBefore: true, hasAfter: true });
  });

  it("counts a line started partway through a second as started by that second", () => {
    // Line 4 starts at 40.6 s, which a citation writes as 0:00:40.
    const late = lines.map((line, index) =>
      index === 4 ? { ...line, timestamp: "2026-01-01T00:00:40.600Z" } : line,
    );
    const page = pageTranscriptLines(late, { atSeconds: 40 }, 4);
    expect(texts(page)).toEqual(["line 3", "line 4", "line 5", "line 6"]);
  });

  it("numbers the turn the first line belongs to", () => {
    // Lines 0-1 are turn 1, 2-4 turn 2, 5 turn 3, 6-9 turn 4.
    const speakers = ["a", "a", "b", "b", "b", "a", "b", "b", "b", "b"];
    const turns = lines.map((line, index) => ({ ...line, userId: speakers[index] }));
    expect(pageTranscriptLines(turns, {}, 3).firstTurn).toBe(1);
    expect(pageTranscriptLines(turns, { end: true }, 3).firstTurn).toBe(4);
    expect(pageTranscriptLines(turns, { after: transcriptLineKey(turns[2]) }, 3).firstTurn).toBe(2);
    expect(pageTranscriptLines(turns, { around: transcriptLineKey(turns[5]) }, 3).firstTurn).toBe(
      3,
    );
    expect(pageTranscriptLines(turns, { around: transcriptLineKey(turns[6]) }, 8).firstTurn).toBe(
      2,
    );
    expect(pageTranscriptLines(turns, { after: transcriptLineKey(turns[9]) }, 3)).toMatchObject({
      lines: [],
      firstTurn: 0,
    });
  });

  it("opens around a line's key", () => {
    const page = pageTranscriptLines(lines, { around: transcriptLineKey(lines[6]) }, 4);
    expect(texts(page)).toEqual(["line 5", "line 6", "line 7", "line 8"]);
  });
});

describe("searchTranscriptLines", () => {
  const lines: TranscriptLine[] = ["The flour mill", "nothing here", "FLOUR sacks", "flour"].map(
    (text, index) => ({
      id: `s${index}:0000`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index * 30)).toISOString(),
      userId: "user-1",
      speaker: "Alice",
      characterName: null,
      text,
    }),
  );

  it("finds lines containing the query, ignoring case", () => {
    const result = searchTranscriptLines(lines, " Flour ", 10);
    expect(result.total).toBe(3);
    expect(result.matches).toEqual([
      { key: transcriptLineKey(lines[0]), seconds: 0, userId: "user-1", text: "The flour mill" },
      { key: transcriptLineKey(lines[2]), seconds: 60, userId: "user-1", text: "FLOUR sacks" },
      { key: transcriptLineKey(lines[3]), seconds: 90, userId: "user-1", text: "flour" },
    ]);
  });

  it("caps the matches but counts them all", () => {
    const result = searchTranscriptLines(lines, "flour", 2);
    expect(result).toMatchObject({ total: 3, offset: 0 });
    expect(result.matches).toHaveLength(2);
    expect(searchTranscriptLines(lines, "  ", 2)).toEqual({
      matches: [],
      total: 0,
      offset: 0,
      current: 0,
    });
  });

  it("returns a later chunk of matches, so every match can be reached", () => {
    const later = searchTranscriptLines(lines, "flour", 2, { offset: 2 });
    expect(later).toMatchObject({ total: 3, offset: 2 });
    expect(later.matches.map((match) => match.text)).toEqual(["flour"]);
    // Past the end starts again at the first match.
    expect(searchTranscriptLines(lines, "flour", 2, { offset: 9 }).offset).toBe(0);
  });

  it("goes to the first match from a line's key, or the first match after the last", () => {
    const from = searchTranscriptLines(lines, "flour", 2, { from: transcriptLineKey(lines[3]) });
    expect(from).toMatchObject({ offset: 1, current: 2 });
    expect(from.matches.map((match) => match.text)).toEqual(["FLOUR sacks", "flour"]);
    expect(searchTranscriptLines(lines, "flour", 2, { from: "9999" })).toMatchObject({
      offset: 0,
      current: 0,
    });
  });

  it("sends the matches before the reading position too, when they fit in one chunk", () => {
    const from = searchTranscriptLines(lines, "flour", 10, { from: transcriptLineKey(lines[2]) });
    expect(from).toMatchObject({ total: 3, offset: 0, current: 1 });
    expect(from.matches).toHaveLength(3);
  });

  it("centres a chunk on the match it goes to when there are more", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      ...lines[0],
      id: `m${String(index).padStart(2, "0")}:0000`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      text: "flour",
    }));
    const middle = searchTranscriptLines(many, "flour", 4, { from: transcriptLineKey(many[10]) });
    expect(middle).toMatchObject({ total: 20, offset: 8, current: 10 });
    const end = searchTranscriptLines(many, "flour", 4, { from: transcriptLineKey(many[19]) });
    expect(end).toMatchObject({ offset: 16, current: 19 });
  });
});

const timelineLine = (
  seconds: number,
  userId: string,
  text = "a few words here",
): TranscriptLine => ({
  id: `s${seconds}:0000`,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString(),
  userId,
  speaker: userId,
  characterName: null,
  text,
});

describe("transcriptTimeline", () => {
  it("gives each stretch to whoever said the most and merges neighbours", () => {
    const timeline = transcriptTimeline(
      [
        timelineLine(0, "dm"),
        timelineLine(10, "dm"),
        timelineLine(40, "kess"),
        timelineLine(55, "kess", "hi"),
        timelineLine(100, "dm"),
      ],
      4,
    );
    expect(timeline.durationSeconds).toBe(100);
    expect(timeline.bands).toEqual([
      { userId: "dm", from: 0, to: 25 },
      { userId: "kess", from: 25, to: 75 },
      { userId: "dm", from: 75, to: 100 },
    ]);
  });

  it("is empty without lines", () => {
    expect(transcriptTimeline([], 10)).toEqual({ durationSeconds: 0, bands: [] });
  });
});

describe("formatTranscriptForInference", () => {
  it("orders utterances by when they were actually said, not by activation start", () => {
    // Alice's activation starts first (T0) but her real speech, per Whisper,
    // happens 8s in. Bob's activation starts 2s later but he speaks immediately.
    // A naive per-activation-timestamp sort would put Alice first; the fix
    // must put Bob first since his utterance's absolute time is earlier.
    const alice = makeSegment({
      segmentId: "a",
      userId: "user-a",
      username: "Alice",
      timestamp: "2026-01-01T00:00:00.000Z",
      whisper: { segments: [{ start: 8, text: "Alice's real words", no_speech_prob: 0.1 }] },
    });
    const bob = makeSegment({
      segmentId: "b",
      userId: "user-b",
      username: "Bob",
      timestamp: "2026-01-01T00:00:02.000Z",
      whisper: { segments: [{ start: 0, text: "Bob's words", no_speech_prob: 0.1 }] },
    });

    const result = formatTranscriptForInference(transcriptOf(alice, bob), []);

    expect(result.indexOf("Bob: Bob's words")).toBeLessThan(
      result.indexOf("Alice: Alice's real words"),
    );
  });

  it("drops individual sub-segments whose own no_speech_prob says it's noise", () => {
    const segment = makeSegment({
      whisper: {
        segments: [
          { start: 0, text: "hello there", no_speech_prob: 0.1 },
          { start: 5, text: "[background noise]", no_speech_prob: 0.95 },
        ],
      },
    });

    const result = formatTranscriptForInference(transcriptOf(segment), []);

    expect(result).toContain("hello there");
    expect(result).not.toContain("[background noise]");
  });

  it("preserves utterance boundaries with elapsed times instead of timestamps", () => {
    const segment = makeSegment({
      whisper: {
        segments: [
          { start: 0, text: "first part", no_speech_prob: 0.1 },
          { start: 3, text: "second part", no_speech_prob: 0.1 },
        ],
      },
    });

    const result = formatTranscriptForInference(transcriptOf(segment), []);

    expect(result).toBe("0:00:00 Alice: first part\nAlice: second part\n");
    expect(result).not.toContain(segment.timestamp);
  });

  it("falls back to the whole-clip text when whisper.segments is missing", () => {
    const segment = makeSegment({
      text: "fallback whole clip text",
      whisper: { text: "fallback whole clip text" },
    });

    const result = formatTranscriptForInference(transcriptOf(segment), []);

    expect(result).toContain("Alice: fallback whole clip text");
  });

  it("falls back to the whole-clip text when whisper.segments is empty", () => {
    const segment = makeSegment({
      text: "fallback whole clip text",
      whisper: { segments: [] },
    });

    const result = formatTranscriptForInference(transcriptOf(segment), []);

    expect(result).toContain("Alice: fallback whole clip text");
  });

  it.each([
    ["null", null],
    ["a string", "garbage"],
    ["segments not an array", { segments: "nope" }],
  ])("falls back without throwing when whisper is malformed (%s)", (_label, whisper) => {
    const segment = makeSegment({ text: "fallback whole clip text", whisper });

    expect(() => formatTranscriptForInference(transcriptOf(segment), [])).not.toThrow();
    const result = formatTranscriptForInference(transcriptOf(segment), []);
    expect(result).toContain("Alice: fallback whole clip text");
  });

  it("drops individual malformed sub-segments while keeping well-formed siblings", () => {
    const segment = makeSegment({
      whisper: {
        segments: [
          { start: 1, text: "good", no_speech_prob: 0.1 },
          { text: "bad, missing start", no_speech_prob: 0.1 },
        ],
      },
    });

    const result = formatTranscriptForInference(transcriptOf(segment), []);

    expect(result).toContain("good");
    expect(result).not.toContain("bad, missing start");
  });

  it("contributes no lines when every sub-segment is noise (not a fallback to top-level text)", () => {
    const noisy = makeSegment({
      text: "should never appear",
      whisper: {
        segments: [
          { start: 0, text: "noise1", no_speech_prob: 0.9 },
          { start: 1, text: "noise2", no_speech_prob: 0.99 },
        ],
      },
    });
    const normal = makeSegment({
      segmentId: "normal",
      userId: "user-b",
      username: "Bob",
      timestamp: "2026-01-01T00:00:05.000Z",
      whisper: { segments: [{ start: 0, text: "the only real line", no_speech_prob: 0.1 }] },
    });

    const result = formatTranscriptForInference(transcriptOf(noisy, normal), []);

    expect(result).not.toContain("should never appear");
    expect(result).toContain("Bob: the only real line");
  });

  it("times a speaker's lines again once a minute has passed", () => {
    const early = makeSegment({
      timestamp: "2026-01-01T00:00:00.000Z",
      whisper: {
        segments: [
          { start: 0, text: "opening", no_speech_prob: 0.1 },
          { start: 59.9, text: "same minute", no_speech_prob: 0.1 },
          { start: 61, text: "a minute on", no_speech_prob: 0.1 },
        ],
      },
    });
    const late = makeSegment({
      segmentId: "late",
      timestamp: "2026-01-01T01:02:10.000Z",
      whisper: { segments: [{ start: 5.7, text: "much later", no_speech_prob: 0.1 }] },
    });

    const result = formatTranscriptForInference(transcriptOf(early, late), []);

    expect(result).toBe(
      "0:00:00 Alice: opening\nAlice: same minute\n0:01:01 Alice: a minute on\n1:02:15 Alice: much later\n",
    );
  });

  it("times every line where a new speaker starts, to the second", () => {
    const alice = makeSegment({
      segmentId: "a",
      userId: "user-a",
      username: "Alice",
      timestamp: "2026-01-01T00:00:00.000Z",
      whisper: {
        segments: [
          { start: 0, text: "hello", no_speech_prob: 0.1 },
          { start: 23.4, text: "and then", no_speech_prob: 0.1 },
        ],
      },
    });
    const bob = makeSegment({
      segmentId: "b",
      userId: "user-b",
      username: "Bob",
      timestamp: "2026-01-01T00:00:12.000Z",
      whisper: { segments: [{ start: 0.6, text: "hi", no_speech_prob: 0.1 }] },
    });

    const result = formatTranscriptForInference(transcriptOf(alice, bob), []);

    // Bob speaks 12.6 s in, so 0:00:12; Alice again at 23.4 s, so 0:00:23,
    // never rounded to the minute.
    expect(result).toBe("0:00:00 Alice: hello\n0:00:12 Bob: hi\n0:00:23 Alice: and then\n");
  });

  it("prepends the cast legend, derived from the finer-grained utterances", () => {
    const segment = makeSegment({
      userId: "user-a",
      username: "Alice",
      whisper: { segments: [{ start: 0, text: "hello", no_speech_prob: 0.1 }] },
    });

    const result = formatTranscriptForInference(transcriptOf(segment), [
      { userId: "user-a", username: "Alice", role: "player", characterName: "Thorin" },
    ]);

    expect(result).toContain("Cast — who is at the table:");
    expect(result).toContain("- Alice plays Thorin");
    expect(result.indexOf("Cast —")).toBeLessThan(result.indexOf("Alice: hello"));
  });

  it("names the GM, players without a character and guests in the legend", () => {
    const line = (segmentId: string, userId: string, username: string) =>
      makeSegment({
        segmentId,
        userId,
        username,
        whisper: { segments: [{ start: 0, text: `${username} talks`, no_speech_prob: 0.1 }] },
      });

    const result = formatTranscriptForInference(
      transcriptOf(
        line("a", "u-guest", "lurker"),
        line("b", "u-gm", "moss"),
        line("c", "u-kat", "kat"),
      ),
      [
        { userId: "u-kat", username: "kat", role: "player", characterName: "Thessaly" },
        { userId: "u-gm", username: "moss", role: "dm", characterName: null },
        { userId: "u-jun", username: "juniper", role: "player", characterName: null },
      ],
    );

    expect(result).toContain(
      [
        "Cast — who is at the table:",
        "- moss is the game master (GM)",
        "- kat plays Thessaly",
        "- juniper (player, character not set)",
        "- lurker (guest, not playing)",
      ].join("\n"),
    );
  });

  it("keeps the characters-only legend for a cast without roles", () => {
    const segment = makeSegment({
      userId: "user-g",
      username: "Gm",
      whisper: { segments: [{ start: 0, text: "hello", no_speech_prob: 0.1 }] },
    });

    const result = formatTranscriptForInference(transcriptOf(segment), [
      { userId: "user-a", username: "Alice", characterName: "Thorin" },
    ]);

    expect(result).toContain(
      "Cast — the players and the characters they play:\n- Alice plays Thorin\n",
    );
    expect(result).not.toContain("guest");
  });

  it("leaves the legend out when the campaign has no members", () => {
    const segment = makeSegment({
      userId: "user-a",
      username: "Alice",
      whisper: { segments: [{ start: 0, text: "hello", no_speech_prob: 0.1 }] },
    });

    expect(formatTranscriptForInference(transcriptOf(segment), [])).not.toContain("Cast —");
  });
});

describe("castLegendLines", () => {
  const table = [
    { userId: "u-gm", username: "moss", role: "dm" as const, characterName: null },
    { userId: "u-kat", username: "kat", role: "player" as const, characterName: "Thessaly" },
  ];

  it("labels members by the name their lines carry and lists each guest once", () => {
    expect(
      castLegendLines(table, [
        { userId: "u-kat", name: "Kat (mobile)" },
        { userId: "u-pip", name: "pip" },
        { userId: "u-pip", name: "pip" },
      ]),
    ).toEqual([
      "- moss is the game master (GM)",
      "- Kat (mobile) plays Thessaly",
      "- pip (guest, not playing)",
    ]);
  });

  it("lists a former player who was heard, with their character, and never as a guest", () => {
    expect(
      castLegendLines(
        [
          ...table,
          { userId: "u-old", username: "oldkat", role: "former", characterName: "Ilse" },
          { userId: "u-gone", username: "gone", role: "former", characterName: null },
          { userId: "u-quiet", username: "quiet", role: "former", characterName: "Mute" },
        ],
        [
          { userId: "u-old", name: "oldkat" },
          { userId: "u-gone", name: "gone" },
        ],
      ),
    ).toEqual([
      "- moss is the game master (GM)",
      "- kat plays Thessaly",
      "- oldkat (former player, played Ilse)",
      "- gone (former player)",
    ]);
  });

  it("calls the DM the game master even with a character name", () => {
    expect(
      castLegendLines([
        { userId: "u-gm", username: "moss", role: "dm", characterName: "Narrator" },
      ]),
    ).toEqual(["- moss is the game master (GM)"]);
  });

  it("is empty without members", () => {
    expect(castLegendLines([], [{ userId: "u-pip", name: "pip" }])).toEqual([]);
  });
});

describe("characterCast", () => {
  it("keeps only players with a character", () => {
    expect(
      characterCast([
        { userId: "u-gm", username: "moss", role: "dm", characterName: null },
        { userId: "u-kat", username: "kat", role: "player", characterName: "Thessaly" },
        { userId: "u-jun", username: "juniper", role: "player", characterName: null },
      ]),
    ).toEqual([{ userId: "u-kat", username: "kat", characterName: "Thessaly" }]);
  });

  it("counts former players' characters only when asked", () => {
    const table = [
      { userId: "u-kat", username: "kat", role: "player" as const, characterName: "Thessaly" },
      { userId: "u-old", username: "oldkat", role: "former" as const, characterName: "Ilse" },
    ];

    expect(characterCast(table).map((member) => member.userId)).toEqual(["u-kat"]);
    expect(characterCast(table, { former: true }).map((member) => member.userId)).toEqual([
      "u-kat",
      "u-old",
    ]);
  });
});

describe("transcriptTableStats", () => {
  it("measures duration and words per speaker, most talkative first", () => {
    const alice = makeSegment({
      userId: "user-a",
      username: "Alice",
      timestamp: "2026-01-01T00:00:00.000Z",
      whisper: { segments: [{ start: 0, text: "one two", no_speech_prob: 0.1 }] },
    });
    const bob = makeSegment({
      segmentId: "b",
      userId: "user-b",
      username: "Bob",
      timestamp: "2026-01-01T00:10:00.000Z",
      whisper: { segments: [{ start: 0, text: "three four five", no_speech_prob: 0.1 }] },
    });

    expect(
      transcriptTableStats(transcriptOf(alice, bob), [
        { userId: "user-a", username: "Alice", characterName: "Thorin" },
      ]),
    ).toEqual({
      durationSeconds: 600,
      speakers: [
        { userId: "user-b", name: "Bob", characterName: null, words: 3 },
        { userId: "user-a", name: "Alice", characterName: "Thorin", words: 2 },
      ],
    });
  });
});

describe("parseTranscript gaps", () => {
  const segment = {
    segmentId: "s1",
    timestamp: "2026-01-01T20:00:00.000Z",
    userId: "u1",
    text: "Hello",
    noSpeechProb: 0,
    whisper: null,
  };

  it("keeps the clips a partial transcript is missing", () => {
    const gaps = [
      {
        segmentId: "s2",
        userId: "u2",
        start: "2026-01-01T20:01:00.000Z",
        end: "2026-01-01T20:01:20.000Z",
        reason: "audio_missing",
      },
    ];
    expect(parseTranscript({ version: 1, segments: [segment], gaps })).toEqual({
      version: 1,
      segments: [segment],
      gaps,
    });
  });

  it("reads transcripts written before gaps were recorded", () => {
    expect(parseTranscript({ version: 1, segments: [segment] })).toEqual({
      version: 1,
      segments: [segment],
    });
  });

  it("rejects malformed gaps", () => {
    expect(() =>
      parseTranscript({ version: 1, segments: [], gaps: [{ segmentId: "s2", reason: "?" }] }),
    ).toThrow(TypeError);
  });
});

describe("withoutClips", () => {
  const all = ["a", "b", "a-2", "a", "b"].map((clip, index) => ({
    id: `${clip}:000${index}`,
    timestamp: `2026-01-01T00:0${index}:00.000Z`,
    userId: "guest:Mae",
    speaker: "Mae",
    characterName: null,
    text: `line ${index}`,
  }));

  it("hides the clips' lines and keeps the transcript's own times", () => {
    const { lines, origin } = withoutClips(all, new Set(["a"]));
    expect(lines.map((line) => line.text)).toEqual(["line 1", "line 2", "line 4"]);
    // The first line is hidden, and the recap's times still count from it.
    expect(origin).toBe(all[0]!.timestamp);
    expect(elapsedSeconds(lines, lines[0]!, origin)).toBe(60);
    expect(pageTranscriptLines(lines, { atSeconds: 130 }, 1, origin).lines[0]!.text).toBe("line 1");
    expect(searchTranscriptLines(lines, "line 4", 5, {}, origin).matches[0]!.seconds).toBe(240);
    expect(transcriptTimeline(lines, 4, origin).durationSeconds).toBe(240);
  });

  it("changes nothing without clips to hide, or with every line hidden", () => {
    expect(withoutClips(all, undefined).lines).toBe(all);
    expect(withoutClips(all, new Set(["a", "a-2", "b"])).lines).toEqual([]);
    expect(withoutClips([], new Set(["a"]))).toEqual({ lines: [], origin: undefined });
  });
});
