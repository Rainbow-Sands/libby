import { expect, test } from "vitest";
import { retiredNamesFromEdits } from "./spelling-fixes.ts";
import type { WorldEditPageRecord } from "./world-edits.ts";

const renamed = (pageId: string, from: string, to: string): WorldEditPageRecord => ({
  pageId,
  change: "edited",
  mergedInto: null,
  merged: [],
  rows: [{ label: "Name", removed: [from], added: [to] }],
});

test("a later edit giving a name back frees it", () => {
  const retired = retiredNamesFromEdits(
    [
      {
        changes: [{ op: "correctSpelling", wrong: "Fen", right: "Venn" }],
        pages: [renamed("p1", "Magister Fen", "Magister Venn")],
        touched: [],
      },
      {
        changes: [{ op: "rename", page: "magister-venn", name: "Magister Fen", keepOldName: true }],
        pages: [renamed("p1", "Magister Venn", "Magister Fen")],
        touched: [],
      },
      {
        changes: [{ op: "correctSpelling", wrong: "Venn", right: "Fen" }],
        pages: [],
        touched: [],
      },
    ],
    new Map([["p1", "magister-fen"]]),
  );
  expect(retired).toEqual({
    everywhere: ["Venn"],
    bySlug: new Map([["magister-fen", ["Magister Venn"]]]),
  });
});

test("an edit from before page records retires only the name the page had then", () => {
  const retired = retiredNamesFromEdits(
    [
      {
        changes: [{ op: "rename", page: "Marla", name: "Marla Venn", keepOldName: true }],
        pages: null,
        // Sessions called it Stranger, then Marla.
        touched: [{ id: "p1", slug: "stranger", name: "Marla" }],
      },
    ],
    new Map([["p1", "stranger"]]),
  );
  expect(retired.bySlug).toEqual(new Map([["stranger", ["Marla"]]]));
});

test("a page merged away passes its retired names to the page it merged into", () => {
  const retired = retiredNamesFromEdits(
    [
      {
        changes: [{ op: "rename", page: "hooded-figure", name: "Marla Venn", keepOldName: true }],
        pages: [renamed("p1", "Hooded Figure", "Marla Venn")],
        touched: [{ id: "p1", slug: "hooded-figure", name: "Hooded Figure" }],
      },
      {
        changes: [{ op: "rename", page: "red", name: "Red Hand", keepOldName: true }],
        pages: [renamed("p2", "Red", "Red Hand")],
        touched: [{ id: "p2", slug: "red", name: "Red" }],
      },
    ],
    new Map([["p2", "red-hand"]]),
    new Map([["hooded-figure", "p2"]]),
  );
  expect(retired.bySlug).toEqual(new Map([["red-hand", ["Hooded Figure", "Red"]]]));
});
