import { describe, expect, it, vi } from "vitest";
import type { WorldPageEditEntry, WorldPageHistoryItem } from "@rainbot/db";
import { undoEntryIndex, undoWorldEdit } from "./world-history.ts";

function edit(editId: string, action: "applied" | "undone"): WorldPageHistoryItem<unknown> {
  const entry: WorldPageEditEntry = {
    editId,
    pageId: "page",
    action,
    at: new Date(),
    by: "Thorin",
    text: "Thorin renamed it",
  };
  return { revision: null, edit: entry };
}
const revision: WorldPageHistoryItem<unknown> = { revision: { sessionId: "s1" }, edit: null };

describe("undoEntryIndex", () => {
  it("offers Undo on the first Edit line of the undoable edit", () => {
    const timeline = [
      revision,
      edit("e1", "applied"),
      edit("e1", "undone"),
      edit("e2", "applied"),
      edit("e2", "applied"),
    ];
    expect(undoEntryIndex(timeline, "e2")).toBe(3);
  });

  it("never offers it on an Undo line", () => {
    expect(undoEntryIndex([edit("e1", "undone")], "e1")).toBe(-1);
  });

  it("offers nothing when no edit can be undone, or it isn't on this page", () => {
    const timeline = [revision, edit("e1", "applied")];
    expect(undoEntryIndex(timeline, null)).toBe(-1);
    expect(undoEntryIndex(timeline, "e9")).toBe(-1);
  });
});

describe("undoWorldEdit", () => {
  it("posts to the card's undo endpoint", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    await undoWorldEdit("c1", "e1", fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledWith("/campaigns/c1/world/edits/e1/undo", { method: "POST" });
  });

  it("throws the server's reason when it refuses", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "The world has changed since this was applied." }), {
          status: 409,
        }),
    );
    await expect(undoWorldEdit("c1", "e1", fetcher as unknown as typeof fetch)).rejects.toThrow(
      "The world has changed since this was applied.",
    );
  });

  it("falls back to a plain line when the reply has no reason", async () => {
    const fetcher = vi.fn(async () => new Response("oops", { status: 500 }));
    await expect(undoWorldEdit("c1", "e1", fetcher as unknown as typeof fetch)).rejects.toThrow(
      "That didn't work. Try again.",
    );
  });
});
