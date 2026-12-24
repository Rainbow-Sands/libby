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
  // Not by the clock: set back, it would hide a removal for longer.
  #newSessionAt: number | null = null;

  // A new gateway session began this long ago, with the bot's place from an
  // earlier one.
  outlivedSession(agoMs = 0): void {
    this.#newSessionAt ??= performance.now() - agoMs;
  }

  // The bot has joined anew since. A voice state with the same session id, from
  // someone muting or moving it, is still about the old place.
  renewed(): void {
    this.#newSessionAt = null;
  }

  mayBeDropped(): boolean {
    return (
      this.#newSessionAt !== null && performance.now() - this.#newSessionAt < OLD_PLACE_LIMIT_MS
    );
  }
}
