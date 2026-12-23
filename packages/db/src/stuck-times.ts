// How long a run, or a campaign's world chain, may go without a change before
// it counts as stopped. Why this long, and the exceptions, are in
// stuck-run-check.ts; it lives here so SQL that module uses can share it.
export const STUCK_PROCESSING_MS = 2 * 60 * 60 * 1000;
