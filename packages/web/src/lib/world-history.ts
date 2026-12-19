import type { WorldPageHistoryItem } from "@rainbot/db";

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

// Undoes an edit Libby applied, through the same endpoint as the Ask Libby
// card's Undo, so the restore and its checks are the same. Throws the server's
// reason when it refuses, such as the world having changed since.
export async function undoWorldEdit(
  campaignId: string,
  editId: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const response = await fetcher(`/campaigns/${campaignId}/world/edits/${editId}/undo`, {
    method: "POST",
  });
  if (response.ok) return;
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  throw new Error(typeof body.error === "string" ? body.error : "That didn't work. Try again.");
}
