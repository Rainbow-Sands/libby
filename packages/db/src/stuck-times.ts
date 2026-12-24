// How long a run, or a campaign's world chain, may go without a change before
// it counts as stopped. Why this long, and the exceptions, are in
// stuck-run-check.ts; it lives here so SQL that module uses can share it.
export const STUCK_PROCESSING_MS = 2 * 60 * 60 * 1000;

// How long the queue that cuts tracks may go without starting or finishing one
// before the tracks in it count as stopped. Longer than converting one recording
// may take (LIMIT_MS in the worker's clip-audio.ts), since long ones may hold
// every slot meanwhile.
export const TRACK_QUEUE_STILL_MS = 3 * 60 * 60 * 1000;
