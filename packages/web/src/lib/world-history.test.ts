import { describe, expect, it, vi } from "vitest";
import type { WorldPageEditEntry, WorldPageHistoryItem } from "@rainbot/db";
import {
  hasOlderEdits,
  hrefAfterUndo,
  undoAndRefresh,
  undoEntryIndex,
  undoWorldEdit,
} from "./world-history.ts";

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
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true, removedPages: [] })));
    expect(await undoWorldEdit("c1", "e1", fetcher as unknown as typeof fetch)).toEqual([]);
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
      "I couldn't undo that. Try again.",
    );
  });
});

describe("hasOlderEdits", () => {
  it("is true while the page lists an edit that stands but can't be undone", () => {
    expect(hasOlderEdits([revision, edit("e1", "applied"), edit("e2", "applied")], "e2")).toBe(
      true,
    );
    expect(hasOlderEdits([edit("e1", "applied")], null)).toBe(true);
  });

  it("is false when every edit here is undoable or already undone", () => {
    expect(hasOlderEdits([revision, edit("e2", "applied")], "e2")).toBe(false);
    expect(hasOlderEdits([edit("e1", "applied"), edit("e1", "undone")], null)).toBe(false);
    expect(hasOlderEdits([revision], null)).toBe(false);
  });
});

describe("hrefAfterUndo", () => {
  const gorm = new URL("https://libby.test/campaigns/c1/world/gorm?asOf=s1");

  it("leads from a deleted page to the page it was split from", () => {
    expect(hrefAfterUndo(gorm, "c1", [{ slug: "gorm", source: "marla-ven" }])).toBe(
      "/campaigns/c1/world/marla-ven?asOf=s1",
    );
  });

  it("leads to the world when the page it came from is gone too", () => {
    expect(hrefAfterUndo(gorm, "c1", [{ slug: "gorm", source: null }])).toBe("/campaigns/c1/world");
  });

  it("stays put when the page being read still stands", () => {
    expect(hrefAfterUndo(gorm, "c1", [])).toBeNull();
    expect(hrefAfterUndo(gorm, "c1", [{ slug: "other", source: "gorm" }])).toBeNull();
    const session = new URL("https://libby.test/campaigns/c1/sessions/s1");
    expect(hrefAfterUndo(session, "c1", [{ slug: "gorm", source: null }])).toBeNull();
  });
});

function navigation() {
  return { goto: vi.fn(async () => {}), invalidateAll: vi.fn(async () => {}) };
}

const reply = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("undoAndRefresh", () => {
  it("sends a reader on the page the undo deleted to the page it came from", async () => {
    const nav = navigation();
    const url = new URL("https://libby.test/campaigns/c1/world/gorm");
    const fetcher = reply({ ok: true, removedPages: [{ slug: "gorm", source: "marla-ven" }] });
    expect(await undoAndRefresh("c1", "e1", url, nav, fetcher)).toBeNull();
    expect(nav.goto).toHaveBeenCalledWith("/campaigns/c1/world/marla-ven", { invalidateAll: true });
    expect(nav.invalidateAll).not.toHaveBeenCalled();
  });

  it("reloads the page in place when it still stands", async () => {
    const nav = navigation();
    const url = new URL("https://libby.test/campaigns/c1/world/marla-ven");
    const fetcher = reply({ ok: true, removedPages: [{ slug: "gorm", source: "marla-ven" }] });
    expect(await undoAndRefresh("c1", "e1", url, nav, fetcher)).toBeNull();
    expect(nav.invalidateAll).toHaveBeenCalledOnce();
    expect(nav.goto).not.toHaveBeenCalled();
  });

  it("reloads after a refusal too, so a stale Undo goes away", async () => {
    const nav = navigation();
    const url = new URL("https://libby.test/campaigns/c1/world/marla-ven");
    const fetcher = reply({ error: "That change was already undone." }, 409);
    expect(await undoAndRefresh("c1", "e1", url, nav, fetcher)).toBe(
      "That change was already undone.",
    );
    expect(nav.invalidateAll).toHaveBeenCalledOnce();
    expect(nav.goto).not.toHaveBeenCalled();
  });

  it("says it couldn't undo when the request never reaches the server", async () => {
    const nav = navigation();
    const url = new URL("https://libby.test/campaigns/c1/world/marla-ven");
    const fetcher = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(await undoAndRefresh("c1", "e1", url, nav, fetcher)).toBe(
      "I couldn't undo that. Try again.",
    );
    expect(nav.invalidateAll).toHaveBeenCalledOnce();
  });
});
