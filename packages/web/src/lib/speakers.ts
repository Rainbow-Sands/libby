function hash(text: string): number {
  let value = 0;
  for (const char of text) value = (value * 31 + char.charCodeAt(0)) | 0;
  return Math.abs(value);
}

// A stable hue for the initials that stand in for a world page's picture.
export function speakerHue(name: string): number {
  return hash(name) % 360;
}

// How many speaker colours app.css has: --speaker-1 and up, one set for each
// theme, picked so that any two differ clearly, also for colour-blind readers.
export const SPEAKER_COLOURS = 8;

// The CSS colour of a slot from speakerSlots.
export function speakerColour(slot: number): string {
  return `var(--speaker-${(slot % SPEAKER_COLOURS) + 1})`;
}

// Which colour each speaker of a session gets, as a slot from 0.
//
// `roster` is the campaign's members in the order they joined. The first
// eight each have a colour of their own, picked from their user id, so they
// keep it in every session, and someone joining changes nobody's.
//
// `groups` are the session's speakers. Within a session no two share a colour
// until all eight are used: members take their own, then everyone else
// (guests, people who left, later members) a free one, sooner one that isn't a
// member's. Beyond eight, the colours used least are used again. Groups are
// settled in turn and the order within one doesn't matter, so the transcript
// passes the recap's speakers first and agrees with the recap.
export function speakerSlots(roster: string[], ...groups: string[][]): Map<string, number> {
  const own = new Map<string, number>();
  for (const userId of roster.slice(0, SPEAKER_COLOURS)) {
    const used = new Set(own.values());
    own.set(userId, slotsFor(userId).find((slot) => !used.has(slot))!);
  }
  const owned = new Set(own.values());

  const slots = new Map<string, number>();
  const uses = Array.from({ length: SPEAKER_COLOURS }, () => 0);
  const give = (userId: string, slot: number) => {
    slots.set(userId, slot);
    uses[slot]++;
  };
  for (const group of groups) {
    const waiting: string[] = [];
    // By user id, not by who spoke first or most, which differ between the
    // recap and the transcript.
    for (const userId of [...new Set(group)].toSorted()) {
      if (slots.has(userId)) continue;
      const slot = own.get(userId);
      if (slot !== undefined && uses[slot] === 0) give(userId, slot);
      else waiting.push(userId);
    }
    for (const userId of waiting) {
      const choices = slotsFor(userId);
      const least = Math.min(...uses);
      give(
        userId,
        choices.find((slot) => uses[slot] === 0 && !owned.has(slot)) ??
          choices.find((slot) => uses[slot] === least)!,
      );
    }
  }
  return slots;
}

// Every slot, in the order this person would take them.
function slotsFor(userId: string): number[] {
  const first = hash(userId);
  return Array.from({ length: SPEAKER_COLOURS }, (_, step) => (first + step) % SPEAKER_COLOURS);
}
