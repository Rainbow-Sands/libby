import type { UndoneWorldEdit, WorldPageHistoryItem } from "@rainbot/db";
import { worldPageHref } from "./world.ts";

// The history entry that offers Undo: the first "Edit" line of the one edit
// that can be undone now (an edit that merged pages can leave more than one
// line on a page). -1 when none can.
export function undoEntryIndex(
  timeline: WorldPageHistoryItem<unknown>[],
  undoableEditId: string | null,
): number {
  if (!undoableEditId) return -1;
  return timeline.findIndex(
    (item) => item.edit?.editId === undoableEditId && item.edit.action === "applied",
  );
}

// Whether the page's history lists an edit that still stands but can't be
// undone any more, so it says why only one edit offers Undo.
export function hasOlderEdits(
  timeline: WorldPageHistoryItem<unknown>[],
  undoableEditId: string | null,
): boolean {
  const undone = new Set(
    timeline.flatMap((item) => (item.edit?.action === "undone" ? [item.edit.editId] : [])),
  );
  return timeline.some(
    (item) =>
      item.edit?.action === "applied" &&
      item.edit.editId !== undoableEditId &&
      !undone.has(item.edit.editId),
  );
}

const UNDO_FAILED = "I couldn't undo that. Try again.";

export type RemovedPages = UndoneWorldEdit["removedPages"];

// Undoes an edit Libby applied, through the same endpoint as the Ask Libby
// card's Undo, so the restore and its checks are the same. Returns the pages
// the undo deleted. Throws the server's reason when it refuses, such as the
// world having changed since.
export async function undoWorldEdit(
  campaignId: string,
  editId: string,
  fetcher: typeof fetch = fetch,
): Promise<RemovedPages> {
  const response = await fetcher(`/campaigns/${campaignId}/world/edits/${editId}/undo`, {
    method: "POST",
  }).catch(() => null);
  if (!response) throw new Error(UNDO_FAILED);
  const body = (await response.json().catch(() => ({}))) as {
    error?: unknown;
    removedPages?: RemovedPages;
  };
  if (response.ok) return Array.isArray(body.removedPages) ? body.removedPages : [];
  throw new Error(typeof body.error === "string" ? body.error : UNDO_FAILED);
}

// Where to go after an undo that deleted the page being read: the page it was
// split from, if that still stands, or else the world index. Null when the
// page being read is still there.
export function hrefAfterUndo(url: URL, campaignId: string, removed: RemovedPages): string | null {
  const here = removed.find((page) => url.pathname === worldPageHref(campaignId, page.slug));
  if (!here) return null;
  return here.source
    ? worldPageHref(campaignId, here.source, url.searchParams.get("asOf"))
    : `/campaigns/${campaignId}/world`;
}

export interface UndoNavigation {
  goto(href: string, options: { invalidateAll: true }): Promise<void>;
  invalidateAll(): Promise<void>;
}

// Undoes an edit and brings the page up to date, from the card or a page's
// history. A deleted page leads to where it came from rather than a 404; a
// refusal still reloads, so an Undo that is stale (an edit undone in another
// tab) goes away. Returns the reason the server refused, or null.
export async function undoAndRefresh(
  campaignId: string,
  editId: string,
  url: URL,
  navigation: UndoNavigation,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  let removed: RemovedPages;
  try {
    removed = await undoWorldEdit(campaignId, editId, fetcher);
  } catch (err) {
    await navigation.invalidateAll();
    return err instanceof Error ? err.message : String(err);
  }
  const href = hrefAfterUndo(url, campaignId, removed);
  if (href) await navigation.goto(href, { invalidateAll: true });
  else await navigation.invalidateAll();
  return null;
}
