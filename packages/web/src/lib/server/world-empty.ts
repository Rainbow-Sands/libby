import type { AiWaitReason, WorldProgress } from "@rainbot/db";

// A piece of the world index's empty-state text: words, or a link to a session.
export type EmptyWorldPart = string | { sessionId: string; label: string; tab?: "world" };

export interface EmptyWorldNote {
  // One paragraph each, for everyone in the campaign.
  lines: EmptyWorldPart[][];
  // For site admins only: how to try a failed world update again.
  adminLine: EmptyWorldPart[] | null;
}

const FILLS_IN = "The world fills in as sessions are recapped.";

// What the world index says while it has no pages, true to where the world
// chain is (getWorldProgress): writing its first session, held, failed, or
// waiting for a session to be recapped. A failed update doesn't stop the
// chain, so Libby says later sessions still add pages. Like the World changes
// tab's WORLD_UPDATE_FAILED_TEXT, a failed update promises nothing and never
// says anyone is looking into it: only a recap rewrite or a site admin's
// Retry world update (in the session menu) puts it back, so only admins hear
// about the retry. That constant speaks of "this session", so the index keeps
// its own sentence naming the session.
export function emptyWorldNote(input: {
  progress: WorldProgress;
  // Each session's number, by id (listWorldSessions).
  numbers: ReadonlyMap<string, number>;
  isAdmin: boolean;
}): EmptyWorldNote {
  const { progress, numbers, isAdmin } = input;
  const session = (sessionId: string, tab?: "world"): EmptyWorldPart => ({
    sessionId,
    label: `Session ${numbers.get(sessionId) ?? "?"}`,
    ...(tab ? { tab } : {}),
  });

  const lines: EmptyWorldPart[][] = [];
  const { writing, failed } = progress;
  if (writing) {
    lines.push(
      writing.blockedBy
        ? blockedLine(session(writing.sessionId), writing.sessionId, writing.blockedBy, session)
        : writing.waitingFor
          ? heldLine(session(writing.sessionId), writing.waitingFor)
          : ["Libby is writing the first pages from ", session(writing.sessionId), " now."],
    );
  }
  if (failed.length) {
    const names = joinParts(failed.map((update) => session(update.sessionId, "world")));
    lines.push(
      writing
        ? ["Libby couldn't add ", ...names, " to the world."]
        : [
            "Libby couldn't add ",
            ...names,
            " to the world, so it has no pages yet. Sessions recapped from here on will still add theirs.",
          ],
    );
  }
  if (!lines.length) {
    const unfinished = progress.unfinishedSessionId;
    lines.push(
      unfinished
        ? [`${FILLS_IN} Its first pages appear once `, session(unfinished), " is recapped."]
        : [
            `${FILLS_IN} Its first pages appear after the ${numbers.size ? "next" : "first"} session finishes.`,
          ],
    );
  }

  const retryable = failed.filter((update) => update.retry === "available");
  const adminLine: EmptyWorldPart[] | null =
    isAdmin && retryable.length
      ? retryable.length === 1
        ? [
            "You can try again with Retry world update in ",
            session(retryable[0]!.sessionId),
            "'s menu.",
          ]
        : [
            "You can try again with Retry world update in the menu of ",
            ...joinParts(retryable.map((update) => session(update.sessionId))),
            ".",
          ]
      : null;
  return { lines, adminLine };
}

// The chain writes nothing while a session has a run in progress, and stops
// at a session from before ledgers until a recap backfill gives it one
// (getWorldProgress's blockedBy, following nextWorldStep). A backfill only
// starts when someone runs it (backfill-recaps), so that line promises no
// time.
function blockedLine(
  first: EmptyWorldPart,
  firstId: string,
  blockedBy: NonNullable<NonNullable<WorldProgress["writing"]>["blockedBy"]>,
  session: (sessionId: string) => EmptyWorldPart,
): EmptyWorldPart[] {
  const lead = ["Libby will write the first pages from ", first];
  if (blockedBy.sessionId !== firstId) {
    return [...lead, " once ", session(blockedBy.sessionId), " is recapped."];
  }
  return blockedBy.reason === "active-run"
    ? [...lead, " once she finishes its recap."]
    : ["Libby needs a recap of ", first, " before she can write the first pages from it."];
}

// The first session is held until the AI settings are fixed or its provider
// answers; Libby carries on by herself either way (see sessionWaitNotice).
function heldLine(session: EmptyWorldPart, reason: AiWaitReason): EmptyWorldPart[] {
  const lead = ["Libby can't write the first pages from ", session, " yet"];
  switch (reason) {
    case "recaps_no_model":
      return [
        ...lead,
        ": no model is set up for recaps. She'll pick it back up as soon as one is.",
      ];
    case "recaps_unreachable":
      return [
        ...lead,
        ": she can't reach the service that adds sessions to the world right now. She'll keep trying and pick this back up as soon as it answers.",
      ];
    case "recaps_busy":
      return [
        ...lead,
        ": her AI service is busy or answering slowly right now. She'll keep trying and pick this back up as soon as it answers.",
      ];
    default:
      return [...lead, ". She'll pick it back up by herself."];
  }
}

// "A", "A and B", "A, B and C".
function joinParts(parts: EmptyWorldPart[]): EmptyWorldPart[] {
  return parts.flatMap((part, index) => {
    if (index === 0) return [part];
    return [index === parts.length - 1 ? " and " : ", ", part];
  });
}
