import { expect, test } from "vitest";
import {
  parseSessionLedger,
  recapDraftSchema,
  recapSectionsSchema,
  renderRecapMarkdown,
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
    recapDraftSchema.safeParse({ ...rest, threads: [{ ...thread, status: "open" }] }).success,
  ).toBe(false);
  expect(
    recapDraftSchema.safeParse({ ...rest, threads: [{ ...thread, status: "advanced" }] }).success,
  ).toBe(true);
});
