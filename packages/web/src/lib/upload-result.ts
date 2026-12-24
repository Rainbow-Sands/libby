import type { ActionResult } from "@sveltejs/kit";

// A session saved without some of the files, each with the reason.
export interface SavedUpload {
  url: string;
  unused: string[];
}

// What an upload sent with XMLHttpRequest (for its progress bar) to a form
// action came to. The action answers in SvelteKit's action JSON, because the
// request says `x-sveltekit-action`; `result` is that answer deserialized, or
// null when the server answered with something else, such as a proxy's page.
export type UploadOutcome =
  | { kind: "redirect"; location: string }
  | { kind: "saved"; saved: SavedUpload }
  | { kind: "error"; message: string };

export function describeGoneSpeaker(file: string): string {
  return `The speaker chosen for ${file} is no longer in this campaign.`;
}
// Follows those when nothing was saved.
export const CHOOSE_ANOTHER_SPEAKER = "Choose another speaker and try again.";

export const UPLOAD_TOO_LARGE =
  "These recordings are more than Libby can take in one upload. Try fewer or smaller files.";
export const UPLOAD_FAILED = "The upload failed. Try again.";
export const UPLOAD_INTERRUPTED =
  "The upload was interrupted. Check your connection and try again.";

export function uploadOutcome(status: number, result: ActionResult | null): UploadOutcome {
  if (status === 413) return { kind: "error", message: UPLOAD_TOO_LARGE };
  if (result?.type === "redirect") return { kind: "redirect", location: result.location };
  const saved = result?.type === "success" ? (result.data?.saved as SavedUpload | undefined) : null;
  if (saved) return { kind: "saved", saved };
  if (result?.type === "failure") {
    const message = (result.data as { message?: unknown } | undefined)?.message;
    return { kind: "error", message: typeof message === "string" ? message : UPLOAD_FAILED };
  }
  if (result?.type === "error") {
    const message = (result.error as { message?: unknown } | undefined)?.message;
    return { kind: "error", message: typeof message === "string" ? message : UPLOAD_FAILED };
  }
  return { kind: "error", message: UPLOAD_FAILED };
}
