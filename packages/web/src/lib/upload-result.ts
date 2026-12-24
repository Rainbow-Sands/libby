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
  | { kind: "pending"; unused: string[] }
  // Not Libby's own answer: what became of the upload has to be asked.
  | { kind: "lost" }
  | { kind: "error"; message: string };

export function describeGoneSpeaker(file: string): string {
  return `The speaker chosen for ${file} is no longer in this campaign.`;
}
// Follows those when nothing was saved.
export const CHOOSE_ANOTHER_SPEAKER = "Choose another speaker and try again.";

export const UPLOAD_TOO_LARGE =
  "These recordings are more than Libby can take in one upload. Try fewer or smaller files.";
// The audio is stored, and the worker makes the session.
export const UPLOAD_PENDING =
  "Libby saved the upload, but can't add the session yet. It will appear in the campaign once she can, so you don't need to upload it again.";
// Follows when it was an earlier try that arrived, sent with another date or
// other speakers than the form has now.
export const EARLIER_DETAILS_KEPT =
  "Your earlier try had already arrived, so Libby used the details you gave then, not the ones you gave this time.";
// For who may delete a session.
export const EARLIER_DETAILS_WRONG =
  "If those details were wrong, delete the session and upload it again.";
// For everyone else.
export const EARLIER_DETAILS_WRONG_ASK =
  "If those details were wrong, ask the DM to delete the session, then upload it again.";
export const UPLOAD_NOT_SAVED =
  "Libby couldn't save the upload and is looking into it. Nothing was added to the campaign, so please try again in a moment.";
export const UPLOAD_INTERRUPTED =
  "The upload was interrupted before Libby had all of it. Check your connection and try again.";
export const UPLOAD_UNCERTAIN =
  "The connection was lost, so Libby can't tell you yet whether the upload arrived. Try again in a moment. She won't add the session twice.";
// Where the browser wouldn't know the upload again after a reload.
export const UPLOAD_UNCERTAIN_HERE =
  "The connection was lost, so Libby can't tell you yet whether the upload arrived. Keep this page open and try again in a moment. She won't add the session twice.";

export function uploadOutcome(status: number, result: ActionResult | null): UploadOutcome {
  if (status === 413) return { kind: "error", message: UPLOAD_TOO_LARGE };
  if (result?.type === "redirect") return { kind: "redirect", location: result.location };
  if (result?.type === "success") {
    const { saved, pending } = (result.data ?? {}) as {
      saved?: SavedUpload;
      pending?: { unused: string[] };
    };
    if (saved) return { kind: "saved", saved };
    if (pending) return { kind: "pending", unused: pending.unused };
  }
  // An error the action didn't expect says nothing of the upload.
  if (result?.type === "failure" || (result?.type === "error" && status < 500)) {
    const said = result.type === "failure" ? result.data : result.error;
    const message = (said as { message?: unknown } | undefined)?.message;
    if (typeof message === "string") return { kind: "error", message };
  }
  return { kind: "lost" };
}
