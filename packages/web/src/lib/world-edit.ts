import type { WorldEditPreview } from "@rainbot/db";

// A proposal as the chat shows it: the preview plus the play order of every
// session it mentions, since the card names sessions by number. The edit
// itself stays on the server: applying it sends only proposalId, which is null
// when the proposal didn't fit the world and so was not held.
export interface ProposedWorldEdit extends WorldEditPreview {
  proposalId: string | null;
  sessionNumbers: Record<string, number>;
}
