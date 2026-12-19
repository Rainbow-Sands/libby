import type { SessionLedger, Transcript, WorldSession } from "@rainbot/db";
import { describe, expect, it } from "vitest";
import {
  SEARCH_DETAILED_SESSIONS,
  SEARCH_MAX_CHARS,
  WINDOW_MAX_SECONDS,
  citation,
  formatCampaignSearch,
  formatTranscriptWindow,
  parseTime,
  searchSession,
  searchTerms,
  searchableSession,
} from "./campaign-search.ts";

const CAST = [{ userId: "u-kat", username: "kat", characterName: "Thessaly Rook" }];

function session(number: number, title: string): WorldSession {
  return { id: `s${number}`, number, title, startedAt: new Date(2026, 0, number) };
}

// One activation per line, `seconds` after the session's first line.
function transcript(lines: [number, string, string][]): Transcript {
  const start = Date.parse("2026-03-07T19:00:00.000Z");
  return {
    version: 1,
    segments: lines.map(([seconds, userId, text], index) => ({
      segmentId: `seg-${index}`,
      timestamp: new Date(start + seconds * 1000).toISOString(),
      userId,
      username: userId.slice(2),
      text,
      noSpeechProb: 0,
      whisper: null,
    })),
  } as Transcript;
}

const EMPTY_LEDGER: SessionLedger = {
  events: [],
  entities: [],
  loot: [],
  threads: [],
  quotes: [],
  rulings: [],
  uncertainties: [],
  leftOff: "At the inn.",
};

const first = searchableSession(
  session(1, "The Lantern in the Fog"),
  {
    ledger: {
      ...EMPTY_LEDGER,
      entities: [
        {
          name: "Magister Venn",
          kind: "npc",
          heardAs: ["Magister Fen"],
          firstSeenThisSession: true,
          note: "Innkeeper of the Drowned Lantern who hired the party.",
          at: "0:09:00",
        },
      ],
      events: [{ at: "0:12:00", summary: "Venn offered twenty gold to find Oriel Thane." }],
    },
    detailedRecord: null,
    transcript: transcript([
      [0, "u-mossgrave", "Welcome to the first session."],
      [550, "u-mossgrave", "I am Magister Venn, keeper of the Drowned Lantern."],
      [600, "u-kat", "A magister running an inn?"],
      [720, "u-mossgrave", "I would pay twenty gold to anyone who finds her."],
    ]),
  },
  CAST,
);

const older = searchableSession(
  session(2, "The Drowned Archive"),
  {
    ledger: null,
    detailedRecord: "## Events\n- Magister Fen lied about Saltreach.\n- The cellar flooded.",
    transcript: transcript([
      [0, "u-kat", "Magister Fen, got it."],
      [3600 + 62, "u-mossgrave", "Venn comes down the stairs."],
    ]),
  },
  CAST,
);

describe("parseTime", () => {
  it("reads h:mm:ss, m:ss and seconds", () => {
    expect(parseTime("1:02:03")).toBe(3723);
    expect(parseTime("42:10")).toBe(2530);
    expect(parseTime("90")).toBe(90);
    expect(parseTime(12.7)).toBe(12);
  });

  it("refuses anything else", () => {
    expect(parseTime("soon")).toBeNull();
    expect(parseTime("1:75")).toBeNull();
    expect(parseTime(null)).toBeNull();
    expect(parseTime(-3)).toBeNull();
  });
});

describe("citation", () => {
  it("is the form the prompt asks answers to use", () => {
    expect(citation(3, 2530)).toBe("(Session 3, 0:42:10)");
    expect(citation(3, null)).toBe("(Session 3)");
  });
});

describe("searchTerms", () => {
  it("splits alternatives on | and drops blanks and repeats", () => {
    expect(searchTerms(" Venn | fen ||VENN ")).toEqual(["venn", "fen"]);
  });
});

describe("searchSession", () => {
  it("finds ledger entries and transcript lines with their times", () => {
    const { notes, transcript: lines } = searchSession(first, "venn");
    expect(notes.map((hit) => [hit.seconds, hit.text])).toEqual([
      [
        540,
        "Magister Venn (npc, first appears this session; also heard as Magister Fen): Innkeeper of the Drowned Lantern who hired the party.",
      ],
      [720, "Event: Venn offered twenty gold to find Oriel Thane."],
    ]);
    expect(lines).toEqual([
      {
        session: 1,
        seconds: 550,
        source: "transcript",
        text: "mossgrave: I am Magister Venn, keeper of the Drowned Lantern.",
      },
    ]);
  });

  it("matches a misheard spelling as an alternative, once per line", () => {
    const { notes, transcript: lines } = searchSession(older, "Venn|Fen|Magister");
    expect(notes.map((hit) => hit.text)).toEqual(["Magister Fen lied about Saltreach."]);
    expect(lines.map((hit) => hit.seconds)).toEqual([0, 3662]);
    expect(lines[0]?.text).toBe("kat (Thessaly Rook): Magister Fen, got it.");
  });
});

describe("searchSession: ranking notes", () => {
  it("puts entries named after the term ahead of ones that only mention it", () => {
    const named = searchableSession(
      session(6, "Crowded"),
      {
        ledger: {
          ...EMPTY_LEDGER,
          entities: [
            {
              name: "Thessaly Rook",
              kind: "character",
              heardAs: [],
              firstSeenThisSession: true,
              note: "Questions Venn about his past.",
              at: "0:00:00",
            },
            {
              name: "Magister Fen",
              kind: "npc",
              heardAs: ["Venn"],
              firstSeenThisSession: true,
              note: "Keeper of the inn.",
              at: "0:09:00",
            },
          ],
          events: [{ at: "0:01:00", summary: "They hear of Venn at the docks." }],
          quotes: [
            { speaker: "Magister Venn", text: "Welcome.", context: "Greeting.", at: "0:09:10" },
          ],
        },
        detailedRecord: null,
        transcript: null,
      },
      CAST,
    );
    expect(searchSession(named, "venn").notes.map((hit) => hit.seconds)).toEqual([540, 550, 0, 60]);
  });
});

describe("formatCampaignSearch", () => {
  it("lists matches oldest session first, each written as a citation", () => {
    const result = formatCampaignSearch([older, first], "Venn|Fen");
    expect(result.indexOf("Session 1: The Lantern in the Fog")).toBeLessThan(
      result.indexOf("Session 2: The Drowned Archive"),
    );
    expect(result).toContain("- (Session 1, 0:09:10) mossgrave: I am Magister Venn");
    expect(result).toContain("- (Session 1, 0:09:00) Magister Venn (npc, first appears");
    expect(result).toContain("- (Session 2) Magister Fen lied about Saltreach.");
    expect(result).toContain("- (Session 2, 1:01:02) mossgrave: Venn comes down the stairs.");
    expect(result).toMatch(/^"venn" or "fen": 3 transcript lines in 2 of 2 sessions/);
  });

  it("caps the lines per session and says how to see the rest", () => {
    const busy = searchableSession(
      session(4, "Many Venns"),
      {
        ledger: null,
        detailedRecord: null,
        transcript: transcript(
          Array.from({ length: 12 }, (_, index) => [index * 10, "u-kat", `Venn ${index}`]),
        ),
      },
      CAST,
    );
    const result = formatCampaignSearch([busy], "venn");
    const shown = result.match(/^- \(Session 4, [^)]*\) kat \(Thessaly Rook\): Venn (\d+)/gm);
    expect(shown?.map((line) => line.split("Venn ")[1])).toEqual([
      "0",
      "1",
      "2",
      "3",
      "8",
      "9",
      "10",
      "11",
    ]);
    expect(result).toContain("Transcript (12 matching lines; the first 4 and last 4):");
    expect(result).toContain("- …4 more lines…");
    expect(result).toContain("These results were cut.");
    expect(result).toContain("readTranscriptWindow");
  });

  it("bounds a long campaign's results, showing the earliest and latest sessions and counting the rest", () => {
    const line = "Thessaly Rook draws her blade and walks toward the flooded gate, ".repeat(3);
    const campaign = Array.from({ length: 40 }, (_, index) =>
      searchableSession(
        session(index + 1, `Night ${index + 1}`),
        {
          ledger: {
            ...EMPTY_LEDGER,
            events: Array.from({ length: 10 }, (_event, e) => ({
              at: `0:${String(e + 10).padStart(2, "0")}:00`,
              summary: `Thessaly Rook did thing ${e}. ${line}`,
            })),
          },
          detailedRecord: null,
          transcript: transcript(
            Array.from({ length: 120 }, (_line, l) => [l * 120, "u-kat", `${line} ${l}`]),
          ),
        },
        CAST,
      ),
    );
    const result = formatCampaignSearch(campaign, "thessaly");
    expect(result.length).toBeLessThanOrEqual(SEARCH_MAX_CHARS);
    expect(result).toMatch(/^"thessaly": 4800 transcript lines in 40 of 40 sessions/);
    expect(result).toMatch(
      /These results were cut: \d+ sessions are shown hit by hit and \d+ more only by count\./,
    );
    const detailed = [...result.matchAll(/^Session (\d+): Night/gm)].map((m) => Number(m[1]));
    expect(detailed.length).toBeGreaterThan(0);
    expect(detailed.length).toBeLessThanOrEqual(SEARCH_DETAILED_SESSIONS);
    expect(detailed[0]).toBe(1);
    expect(detailed).toContain(40);
    const counted = [
      ...result.matchAll(
        /^- Session (\d+): Night \d+: 10 notes, 120 lines; first at \(Session \d+, 0:00:00\)$/gm,
      ),
    ];
    expect(counted).toHaveLength(40 - detailed.length);
  });

  it("refuses terms too short to mean anything", () => {
    expect(formatCampaignSearch([first], "a|Venn")).toBe(
      '"a" is too short to search for; give at least 3 letters.',
    );
  });

  it("says when nothing matches", () => {
    expect(formatCampaignSearch([first, older], "dragon")).toBe(
      'Nothing in 2 sessions matches "dragon". Try another spelling or a shorter phrase.',
    );
    expect(formatCampaignSearch([first], " | ")).toMatch(/Give a name/);
  });
});

describe("formatTranscriptWindow", () => {
  it("shows every line in the window with its own time and the speaker's character", () => {
    const result = formatTranscriptWindow(first.session, first.lines, 540, 610);
    expect(result.split("\n")).toEqual([
      "Session 1: The Lantern in the Fog, from 0:09:00 to 0:10:10 of 0:12:00.",
      "[0:09:10] mossgrave: I am Magister Venn, keeper of the Drowned Lantern.",
      "[0:10:00] kat (Thessaly Rook): A magister running an inn?",
    ]);
  });

  it("reads ten minutes when no end is given, and at most the window limit", () => {
    const long = searchableSession(
      session(5, "Long"),
      {
        ledger: null,
        detailedRecord: null,
        transcript: transcript(
          Array.from({ length: 50 }, (_, index) => [index * 120, "u-kat", `Line ${index}`]),
        ),
      },
      CAST,
    );
    const defaulted = formatTranscriptWindow(long.session, long.lines, 0, null);
    expect(defaulted).toContain("from 0:00:00 to 0:10:00 of 1:38:00.");
    expect(defaulted).not.toContain("read on");

    const capped = formatTranscriptWindow(long.session, long.lines, 600, 3 * 3600);
    expect(capped).toContain(`from 0:10:00 to 0:30:00`);
    expect(capped).toContain(`at most ${WINDOW_MAX_SECONDS / 60} minutes; read on from 0:30:00.`);
    expect(capped.split("\n").filter((line) => line.startsWith("["))).toHaveLength(11);
  });

  it("says when a stretch is silent or there is no transcript", () => {
    expect(formatTranscriptWindow(first.session, first.lines, 60, 120)).toContain(
      "Nobody spoke in this stretch.",
    );
    expect(formatTranscriptWindow(first.session, [], 0, null)).toBe("Session 1 has no transcript.");
  });
});
