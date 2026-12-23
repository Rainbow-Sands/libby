// How long after a new gateway session began a leave may be Discord's own doing.
export const OLD_PLACE_LIMIT_MS = 60_000;

// Tells whether the bot leaving voice may be Discord dropping its place there,
// rather than someone removing it: the one rule for a live recording
// (voice-connection.ts) and for one that recovery still has to get to
// (pending-recovery.ts).
//
// After a crash or a lost gateway session Discord goes on showing the bot in
// voice, and drops that place some time after a new session began. That looks
// exactly like a removal, but nobody asked it to stop. It is granted for one
// minute in all: a gateway that keeps starting sessions must not hide a removal
// for ever.
export class OldVoicePlace {
  #newSessionAt: number | null = null;

  // A new gateway session began, with the bot's place from an earlier one.
  outlivedSession(at = Date.now()): void {
    this.#newSessionAt ??= at;
  }

  // Discord put the bot in a channel since.
  renewed(): void {
    this.#newSessionAt = null;
  }

  mayBeDropped(): boolean {
    return this.#newSessionAt !== null && Date.now() - this.#newSessionAt < OLD_PLACE_LIMIT_MS;
  }
}
