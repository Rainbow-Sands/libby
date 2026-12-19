import type { ProposalStatus } from "$lib/world-edit";

export type CardState =
  | { kind: "proposed" }
  | { kind: "working" }
  // editId is null for an edit whose record is gone, which cannot be undone.
  // report is what applying said, shown only on the card that applied it.
  | { kind: "applied"; editId: string | null; report: string | null }
  | { kind: "undone" }
  | { kind: "cancelled" }
  // Restored after it was cancelled or expired: it can no longer be applied.
  | { kind: "closed" };

// Where a proposal card starts: open when Libby just made it, otherwise as the
// server says its proposal stands, so an applied one is never offered again.
export function initialCardState(status: ProposalStatus | undefined): CardState {
  if (!status || status.state === "open") return { kind: "proposed" };
  if (status.state === "closed") return { kind: "closed" };
  return status.undone
    ? { kind: "undone" }
    : { kind: "applied", editId: status.editId, report: null };
}
