import path from "node:path";
import { readFileSync, rmSync } from "./disk.ts";
import { replaceNote } from "./removed-clips.ts";
import { msSinceShared, sharedMoment, type SharedMoment } from "./time-passed.ts";

// Beside a session's clips: what only the running process knows about whose
// session it is, for the one after it. While the gateway is down Libby records
// people without seeing who they are, and checks once it is back. If the process
// ends before that, the next one would take everybody who has a clip for one of
// the session's people, and nobody who was there without a word.
const FILE_NAME = "stranger-clips.json";

export interface StrangerNote {
  // The clips of people who weren't known to be part of the session, by segment
  // id, with their user ids.
  strangers: ReadonlyMap<string, string>;
  // Those who were in the channel during the session without being one of the
  // campaign's members. Members are looked up anew: one taken out of the campaign
  // must not count because of this note.
  guests: readonly string[];
  // The clips that go if only strangers are found (UnseenClips.ofStrangers).
  removable: readonly string[];
  // When the process was last alive, as far as `removable` needs it.
  seenAt: SharedMoment | null;
}

const NOTHING: StrangerNote = { strangers: new Map(), guests: [], removable: [], seenAt: null };

// A process that was gone for longer may have missed that the session's people
// were still there, so it removes nothing.
const MAX_GONE_MS = 2 * 60_000;

export interface StrangerClips {
  // A clip has begun.
  add: (segmentId: string, userId: string) => void;
  // Someone may have become part of the session, or the gateway is gone.
  update: () => void;
  // Called every minute.
  stillHere: () => void;
}

export interface StrangerClipsOptions {
  // SessionCompany's.
  knows: (userId: string) => boolean;
  // Null while nobody can tell guests from members.
  guests: () => Iterable<string> | null;
  removable: () => readonly string[];
}

/** Keeps the note up to date. */
export function trackStrangerClips(
  sessionDir: string,
  { knows, guests, removable }: StrangerClipsOptions,
): StrangerClips {
  let strangers = new Map<string, string>();
  // What the note on disk says, null until the one of the process before could be
  // read. It isn't replaced before that: who is in it would count as one of the
  // session's people.
  let written: string | null = null;
  let onDisk: Omit<StrangerNote, "seenAt"> = NOTHING;
  const readNote = () => {
    if (written !== null) return true;
    try {
      const note = readStrangerNote(sessionDir);
      strangers = new Map([...note.strangers, ...strangers]);
      written = contentOf(note);
      onDisk = note;
    } catch (error) {
      console.error(`[session] could not read the strangers' clips of ${sessionDir}:`, error);
      return false;
    }
    return true;
  };
  readNote();
  const update = (alive = false) => {
    if (!readNote()) return;
    strangers = new Map([...strangers].filter(([, userId]) => !knows(userId)));
    // Not those of the process before: this one has looked who is there, or will.
    const guestsNow = guests();
    const note = {
      strangers,
      guests: guestsNow ? [...guestsNow].toSorted() : onDisk.guests,
      // A guest nobody noted would be taken for a stranger.
      removable: guestsNow ? removable() : [],
    };
    const content = contentOf(note);
    if (content === written && !(alive && note.removable.length > 0)) return;
    try {
      if (content === contentOf(NOTHING)) remove(sessionDir);
      else {
        replaceNote(sessionDir, FILE_NAME, { ...JSON.parse(content), seenAt: sharedMoment() });
      }
      written = content;
      onDisk = note;
    } catch (error) {
      console.error(`[session] could not note strangers' clips in ${sessionDir}:`, error);
      // The old note must not take away a clip that stays by now. Without a note
      // none goes, and it is written again on the next occasion.
      if (onDisk.removable.every((id) => note.removable.includes(id))) return;
      try {
        remove(sessionDir);
        written = contentOf(NOTHING);
        onDisk = { ...onDisk, removable: [] };
      } catch (removeError) {
        console.error(`[session] could not remove the old note in ${sessionDir}:`, removeError);
      }
    }
  };
  return {
    add: (segmentId, userId) => {
      strangers.set(segmentId, userId);
      update();
    },
    update: () => update(),
    stillHere: () => update(true),
  };
}

const contentOf = ({ strangers, guests, removable }: Omit<StrangerNote, "seenAt">): string =>
  JSON.stringify({ strangers: Object.fromEntries(strangers), guests, removable });

// Throws when the disk fails to say, which may pass. A damaged note counts as none:
// better a stranger who counts as one of the session's people than its people
// who don't.
export function readStrangerNote(sessionDir: string): StrangerNote {
  let json: string;
  try {
    json = readFileSync(path.join(sessionDir, FILE_NAME), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return NOTHING;
    throw error;
  }
  try {
    const note = JSON.parse(json) as Record<string, unknown>;
    const values = Object.values(note);
    // As it was written before it said more.
    if (values.length > 0 && values.every(isString)) {
      return { ...NOTHING, strangers: new Map(Object.entries(note) as [string, string][]) };
    }
    const strangers = Object.entries(note.strangers as object) as [string, unknown][];
    const { guests, removable } = note;
    if (strangers.every(([, userId]) => isString(userId)) && areIds(guests) && areIds(removable)) {
      return {
        strangers: new Map(strangers as [string, string][]),
        guests,
        removable,
        seenAt: parseMoment(note.seenAt),
      };
    }
  } catch {
    // Below.
  }
  console.error(`[session] the note of strangers' clips in ${sessionDir} is damaged`);
  return NOTHING;
}

const isString = (value: unknown): value is string => typeof value === "string";
const areIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function parseMoment(value: unknown): SharedMoment | null {
  const { boot, awake, up, clock } = (value ?? {}) as Partial<Record<keyof SharedMoment, unknown>>;
  return isString(boot) && [awake, up, clock].every(Number.isFinite)
    ? { boot, awake: awake as number, up: up as number, clock: clock as number }
    : null;
}

// Which clips of the process before go, now that only other people than `people`
// are found. None if it has been gone for long, or nobody knows for how long.
export function clipsToRemove(note: StrangerNote, people: ReadonlySet<string>): string[] {
  const gone = msSinceShared(note.seenAt);
  if (gone === null || gone > MAX_GONE_MS) return [];
  return note.removable.filter((segmentId) => {
    const userId = note.strangers.get(segmentId);
    return userId !== undefined && !people.has(userId);
  });
}

// Once nobody can go on with the session.
export function forgetStrangerClips(sessionDir: string): void {
  try {
    remove(sessionDir);
  } catch (error) {
    console.error(`[session] could not remove ${FILE_NAME} in ${sessionDir}:`, error);
  }
}

function remove(sessionDir: string): void {
  for (const name of [FILE_NAME, `${FILE_NAME}.tmp`]) {
    rmSync(path.join(sessionDir, name), { force: true });
  }
}
