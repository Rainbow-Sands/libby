import { expect, test } from "vitest";
import type { SessionLedger } from "./session-notes.ts";
import {
  correctLedgerSpelling,
  correctSessionWorldChangesSpelling,
  correctWorldReportSpelling,
  correctSpelling,
  correctSpellings,
  countSpelling,
  matchCase,
  openProposedRenames,
} from "./spelling.ts";

const marla = { wrong: "Marla Ven", right: "Marla Venn" };
const village = { wrong: "Holomere", right: "Hollowmere" };

test("replaces whole words only, and counts each replacement", () => {
  expect(correctSpelling("Marla Ven met Marla Venn and Marla Vendt.", marla)).toEqual({
    text: "Marla Venn met Marla Venn and Marla Vendt.",
    count: 1,
  });
  expect(correctSpelling("Marla Ven's tavern, by Marla  Ven.", marla)).toEqual({
    text: "Marla Venn's tavern, by Marla Venn.",
    count: 2,
  });
});

test("follows the case of the text it replaces", () => {
  expect(matchCase("MARLA VEN", marla)).toBe("MARLA VENN");
  expect(matchCase("marla ven", marla)).toBe("marla venn");
  expect(matchCase("Marla ven", marla)).toBe("Marla Venn");
  expect(correctSpelling("HOLOMERE and holomere and Holomere", village).text).toBe(
    "HOLLOWMERE and hollowmere and Hollowmere",
  );
});

test("a fix of case alone matches exactly", () => {
  const fix = { wrong: "the grey widow", right: "the Grey Widow" };
  expect(correctSpelling("On the grey widow, The Grey Widow sails.", fix)).toEqual({
    text: "On the Grey Widow, The Grey Widow sails.",
    count: 1,
  });
});

test("running a fix twice changes nothing the second time", () => {
  const once = correctSpellings("Marla Ven of Holomere", [marla, village]);
  expect(once).toEqual({ text: "Marla Venn of Hollowmere", count: 2 });
  expect(correctSpellings(once.text, [marla, village])).toEqual({ text: once.text, count: 0 });
});

test("counts what is left, never the right spelling", () => {
  expect(countSpelling("Marla Ven and Marla Venn", marla)).toBe(1);
  expect(countSpelling("Marla Ven", { wrong: "Ven", right: "Marla Ven" })).toBe(0);
  expect(countSpelling("Ven alone", { wrong: "Ven", right: "Marla Ven" })).toBe(1);
});

test("a ledger reads with the corrected spellings, keeping the old one as heard-as", () => {
  const ledger: SessionLedger = {
    events: [{ at: "0:01:00", summary: "The party meets Marla Ven in Holomere." }],
    entities: [
      {
        name: "Marla Ven",
        kind: "npc",
        heardAs: ["Marla"],
        firstSeenThisSession: true,
        note: "Barkeep in Holomere.",
        at: "0:01:00",
      },
    ],
    loot: [{ item: "Key", holder: "Marla Ven", note: "From Holomere.", at: "0:02:00" }],
    threads: [{ title: "Marla Ven's debt", status: "new", note: "", at: "0:02:00" }],
    quotes: [{ speaker: "Marla Ven", text: "Welcome to Holomere.", context: "", at: "0:01:00" }],
    rulings: [{ ruling: "Marla Ven rolls with advantage.", at: "0:03:00" }],
    uncertainties: ["Holomere may be misheard."],
    leftOff: "Leaving Holomere.",
    gmNotes: [{ text: "Marla Ven secretly owns Holomere.", at: "0:04:00" }],
  };
  const fixed = correctLedgerSpelling(ledger, [marla, village]);
  expect(fixed.gmNotes).toEqual([{ text: "Marla Venn secretly owns Hollowmere.", at: "0:04:00" }]);
  // Only an entity's heard-as and the possible mishearings keep the old
  // spelling.
  expect(fixed.uncertainties).toEqual(["Holomere may be misheard."]);
  expect(JSON.stringify({ ...fixed, entities: [], uncertainties: [] })).not.toMatch(
    /Marla Ven\b|Holomere/,
  );
  expect(fixed.entities[0]).toMatchObject({
    name: "Marla Venn",
    heardAs: ["Marla", "Marla Ven"],
    note: "Barkeep in Hollowmere.",
  });
  expect(fixed.loot[0].holder).toBe("Marla Venn");
  expect(correctLedgerSpelling(ledger, [])).toBe(ledger);
});

test("leaves text alone that already has a right spelling containing the wrong one", () => {
  const first = { wrong: "Marla", right: "Marla Venn" };
  expect(correctSpelling("Marla Venn met Marla. MARLA VENN nodded.", first)).toEqual({
    text: "Marla Venn met Marla Venn. MARLA VENN nodded.",
    count: 1,
  });
  expect(countSpelling("Marla Venn met Marla.", first)).toBe(1);
  expect(countSpelling("Marla Venn met Marla Venn.", first)).toBe(0);
  const taro = { wrong: "Ven", right: "Ven Taro" };
  expect(correctSpelling("Ven Taro and Ven", taro).text).toBe("Ven Taro and Ven Taro");
  const ledger = correctLedgerSpelling(
    {
      events: [{ at: "0:01:00", summary: "Marla Venn poured." }],
      entities: [],
      loot: [],
      threads: [],
      quotes: [],
      rulings: [],
      uncertainties: [],
      leftOff: "",
      gmNotes: [],
    },
    [first],
  );
  expect(ledger.events[0].summary).toBe("Marla Venn poured.");
});

test("straight and curly apostrophes are the same", () => {
  const rusk = { wrong: "O'Rusk", right: "O'Rourke" };
  expect(correctSpelling("O’Rusk’s ship and O'Rusk", rusk)).toEqual({
    text: "O’Rourke’s ship and O'Rourke",
    count: 2,
  });
  expect(countSpelling("O’Rusk sailed.", rusk)).toBe(1);
  expect(countSpelling("O’Rourke sailed.", rusk)).toBe(0);
});

test("a word goes on through combining marks and hyphens between letters", () => {
  const ven = { wrong: "Ven", right: "Venn" };
  expect(correctSpelling("Ven\u0303 and Ven-Taro and Ven's - Ven -", ven)).toEqual({
    text: "Ven\u0303 and Ven-Taro and Venn's - Venn -",
    count: 2,
  });
});

test("counts a misspelling a hyphen joins to another word as left, and leaves it", () => {
  expect(correctSpelling("Holomere-born sailors", village)).toEqual({
    text: "Holomere-born sailors",
    count: 0,
  });
  expect(countSpelling("Holomere-born sailors from Holomere", village)).toBe(2);
  expect(countSpelling("Hollowmere-born sailors", village)).toBe(0);
});

test("a fix of the apostrophe alone matches it exactly", () => {
  expect(correctSpelling("O'Rusk met O’Rusk.", { wrong: "O'Rusk", right: "O’Rusk" })).toEqual({
    text: "O’Rusk met O’Rusk.",
    count: 1,
  });
  expect(correctSpelling("O'Rusk met O’Rusk.", { wrong: "O’Rusk", right: "O'Rusk" })).toEqual({
    text: "O'Rusk met O'Rusk.",
    count: 1,
  });
  expect(countSpelling("O’Rusk sailed.", { wrong: "O'Rusk", right: "O’Rusk" })).toBe(0);
});

test("corrects a world update report as it is read, keeping what was heard", () => {
  const report = {
    possibleDuplicates: [
      { first: "Marla Ven", second: "The Barkeep", reason: "Both run the bar in Holomere." },
    ],
    nameCorrections: [
      { heard: "Marla", canonical: "Marla Ven" },
      { heard: "Hollow Mere", canonical: "Holomere" },
      { heard: "marla venn", canonical: "Marla Ven" },
      { heard: "Rusk", canonical: "Captain Rusk" },
    ],
  };
  expect(correctWorldReportSpelling(report, [marla, village])).toEqual({
    possibleDuplicates: [
      { first: "Marla Venn", second: "The Barkeep", reason: "Both run the bar in Hollowmere." },
    ],
    nameCorrections: [
      { heard: "Marla", canonical: "Marla Venn" },
      { heard: "Hollow Mere", canonical: "Hollowmere" },
      { heard: "Rusk", canonical: "Captain Rusk" },
    ],
  });
  expect(correctWorldReportSpelling(report, [])).toBe(report);
});

test("corrects a session's World changes report and pages together", () => {
  const changes = {
    status: "done" as const,
    report: {
      possibleDuplicates: [],
      nameCorrections: [{ heard: "Marla", canonical: "Marla Ven" }],
    },
    pages: [
      {
        slug: "marla-ven",
        kind: "npc" as const,
        avatarId: null,
        created: true,
        name: "Marla Ven",
        holder: null,
        summary: null,
        status: null,
        renamedFrom: null,
        added: [],
        superseded: [],
      },
    ],
  };
  const fixed = correctSessionWorldChangesSpelling(changes, [marla]);
  expect(fixed.report?.nameCorrections).toEqual([{ heard: "Marla", canonical: "Marla Venn" }]);
  expect(fixed.pages[0].name).toBe("Marla Venn");
  expect(correctSessionWorldChangesSpelling({ ...changes, report: null }, [marla]).report).toBe(
    null,
  );
});

function renamePage(slug: string, name: string, extra = {}) {
  return { slug, content: { name, ...extra } };
}

test("openProposedRenames keeps only renames the world still needs", () => {
  const proposals = [
    // Still open, shown under the page's name today.
    { page: "venn", from: "Magister Venn", to: "Magister Fen" },
    // The page took the name since.
    { page: "oriel", from: "Oriel Thain", to: "Oriel Thane" },
    // A person renamed it away from that name, or took the name off it.
    { page: "pell", from: "Pell", to: "Clerk Pel" },
    { page: "rook", from: "Thessaly Rook", to: "Tessa Rook" },
    // A person respelled that name everywhere.
    { page: "sato", from: "Broker Sato", to: "Broker Satto" },
    // The page is gone, merged into another.
    { page: "lantern", from: "The Drowned Lantern", to: "The Drowned Lanturn" },
  ];
  expect(
    openProposedRenames(
      proposals,
      [
        renamePage("venn", "Magister Venn the Elder"),
        renamePage("oriel", "oriel thane"),
        renamePage("pell", "Pell", { retired: ["Clerk Pel"] }),
        renamePage("rook", "Thessaly Rook", { removed: { names: ["tessa rook"], facts: [] } }),
        renamePage("sato", "Broker Sato"),
      ],
      [{ wrong: "Satto", right: "Sato" }],
    ),
  ).toEqual([{ page: "venn", from: "Magister Venn the Elder", to: "Magister Fen" }]);
  // Reports stored before proposals existed have none.
  expect(openProposedRenames(undefined, [], [])).toEqual([]);
  // Correcting a report's spelling keeps its proposals for this to read.
  const report = { possibleDuplicates: [], nameCorrections: [], proposedRenames: proposals };
  expect(correctWorldReportSpelling(report, [marla]).proposedRenames).toEqual(proposals);
});
