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
        snapshot: null,
      },
      {
        changes: [{ op: "rename", page: "magister-venn", name: "Magister Fen", keepOldName: true }],
        pages: [renamed("p1", "Magister Venn", "Magister Fen")],
        snapshot: null,
      },
      {
        changes: [{ op: "correctSpelling", wrong: "Venn", right: "Fen" }],
        pages: [],
        snapshot: null,
      },
    ],
    new Map([["p1", "magister-fen"]]),
  );
  expect(retired).toEqual({
    everywhere: ["Venn"],
    bySlug: new Map([["magister-fen", ["Magister Venn"]]]),
  });
});
