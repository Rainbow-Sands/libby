import { expect, test } from "vitest";
import { formatRecapFields, setRecapField } from "./recap-edits.ts";
import {
  parseSessionLedger,
  recapDraftSchema,
  recapSectionsSchema,
  renderRecapMarkdown,
  withoutGmNotes,
  type RecapSections,
} from "./session-notes.ts";

test("ledgers stored with abandoned threads read them as advanced", () => {
  const ledger = parseSessionLedger({
    events: [],
    entities: [],
    loot: [],
    threads: [
      {
        title: "The windmill",
        status: "abandoned",
        note: "They refused to go back.",
        at: "1:02:03",
      },
      { title: "Find the children", status: "resolved", note: "Found.", at: "0:10:00" },
    ],
    quotes: [],
    rulings: [],
    uncertainties: [],
    leftOff: "At the inn.",
  });
  expect(ledger.threads.map((thread) => thread.status)).toEqual(["advanced", "resolved"]);
});

const older = {
  events: [],
  entities: [],
  loot: [],
  threads: [],
  quotes: [],
  rulings: [],
  uncertainties: [],
  leftOff: "At the inn.",
};

test("ledgers stored before GM notes read with none", () => {
  expect(parseSessionLedger(older).gmNotes).toEqual([]);
  const note = { text: "The key opens the Abbess vault.", at: "0:25:14" };
  expect(parseSessionLedger({ ...older, gmNotes: [note] }).gmNotes).toEqual([note]);
});

const recap = (overrides: Partial<RecapSections> = {}): RecapSections => ({
  recap: "They sailed.",
  leftOff: "At sea.",
  openThreads: [],
  loot: [],
  epicMoments: [],
  newFaces: [],
  rulings: [],
  ...overrides,
});

test("the recap's markdown counts the open quests it doesn't name", () => {
  const thread = { title: "Find Venn", status: "open" as const, note: "Still missing.", at: null };
  expect(renderRecapMarkdown(recap({ openThreads: [thread], moreOpenThreads: 4 }))).toContain(
    "## Open threads\n\n- **Find Venn** (Still open): Still missing.\n- And 4 more open quests in the world.",
  );
  expect(renderRecapMarkdown(recap({ moreOpenThreads: 1 }))).toContain(
    "## Open threads\n\n- And 1 more open quest in the world.",
  );
  // Recaps from before the list was capped have no count.
  expect(renderRecapMarkdown(recap({ openThreads: [thread] }))).not.toContain("more open");
  expect(renderRecapMarkdown(recap({ moreOpenThreads: 0 }))).not.toContain("Open threads");
});

test("stored recaps parse with or without the count, and the model may only write touched threads", () => {
  const old = recap({
    openThreads: [{ title: "Find Venn", status: "open", note: "Untouched.", at: null }],
  });
  expect(recapSectionsSchema.parse(old)).toEqual(old);
  expect(recapSectionsSchema.parse({ ...old, moreOpenThreads: 3 }).moreOpenThreads).toBe(3);
  const { openThreads: _, ...rest } = old;
  const thread = { title: "Find Venn", note: "Untouched.", at: null };
  expect(
    recapDraftSchema.safeParse({ ...rest, gmNotes: [], threads: [{ ...thread, status: "open" }] })
      .success,
  ).toBe(false);
  expect(
    recapDraftSchema.safeParse({
      ...rest,
      gmNotes: [],
      threads: [{ ...thread, status: "advanced" }],
    }).success,
  ).toBe(true);
});

const sections = recap({ recap: "The party found a brass key.", leftOff: "In the cellar." });

test("a recap's GM notes come last, labelled as said out of character", () => {
  const markdown = renderRecapMarkdown({
    ...sections,
    gmNotes: [{ text: "The key opens the Abbess vault.", at: "0:25:14" }],
  });
  expect(markdown).toBe(
    [
      "The party found a brass key.",
      "## Where we left off\n\nIn the cellar.",
      "## GM's notes\n\nSaid out of character at the table. The characters don't know this yet.\n\n- The key opens the Abbess vault.",
    ].join("\n\n"),
  );
  expect(withoutGmNotes(markdown)).toBe(renderRecapMarkdown(sections));
});

test("the model must write GM notes; recaps stored before them parse without", () => {
  const { openThreads: _, ...rest } = recap();
  expect(recapDraftSchema.safeParse({ ...rest, threads: [] }).success).toBe(false);
  expect(recapSectionsSchema.parse(recap()).gmNotes).toBeUndefined();
});

test("recaps stored before GM notes render without them", () => {
  expect(renderRecapMarkdown(sections)).not.toContain("GM's notes");
  expect(withoutGmNotes(renderRecapMarkdown(sections))).toBe(renderRecapMarkdown(sections));
});

test("a GM note is a recap field Libby can quote and fix", () => {
  const noted: RecapSections = {
    ...sections,
    gmNotes: [{ text: "The key opens the Abess vault.", at: "0:25:14" }],
  };
  expect(formatRecapFields(noted)).toContain("[gmNotes.0] The key opens the Abess vault.");
  expect(setRecapField(noted, "gmNotes.0", "The key opens the Abbess vault.")).toBe(true);
  expect(noted.gmNotes![0]!.text).toBe("The key opens the Abbess vault.");
  expect(setRecapField(noted, "gmNotes.1", "x")).toBe(false);
  expect(setRecapField(sections, "gmNotes.0", "x")).toBe(false);
});
