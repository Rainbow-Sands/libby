import { describe, expect, it } from "vitest";
import { initialCardState } from "./world-edit-card.ts";

describe("initialCardState", () => {
  it("opens a card Libby just made", () => {
    expect(initialCardState(undefined)).toEqual({ kind: "proposed" });
  });

  it("keeps a restored open proposal applicable", () => {
    expect(initialCardState({ state: "open" })).toEqual({ kind: "proposed" });
  });

  it("shows a restored applied proposal as applied, with its edit to undo", () => {
    expect(initialCardState({ state: "applied", editId: "edit-1", undone: false })).toEqual({
      kind: "applied",
      editId: "edit-1",
      report: null,
    });
  });

  it("shows an applied proposal whose edit was undone as undone", () => {
    expect(initialCardState({ state: "applied", editId: "edit-1", undone: true })).toEqual({
      kind: "undone",
    });
  });

  it("closes a proposal that was cancelled or expired", () => {
    expect(initialCardState({ state: "closed" })).toEqual({ kind: "closed" });
  });
});
