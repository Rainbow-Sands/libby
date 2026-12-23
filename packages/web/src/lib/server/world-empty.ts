import type { SessionWaitReason, WorldHeadStop, WorldProgress } from "@rainbot/db";

// A piece of the world index's empty-state text: words, a link to a session,
// or a link to another page (the admin failures page).
export type EmptyWorldPart =
  | string
  | { sessionId: string; label: string; tab?: "world" }
  | { href: string; label: string };

export interface EmptyWorldNote {
  // One paragraph each, for everyone in the campaign.
  lines: EmptyWorldPart[][];
  // For site admins only: how to try a failed world update again.
  adminLine: EmptyWorldPart[] | null;
}

const FILLS_IN = "The world fills in as sessions are recapped.";
const AWARE = "Libby is aware of this and looking into it.";

// What the world index and the campaign page's World card say while the world
// has no pages, true to where the world chain is (getWorldProgress): writing
// its first session, held, stalled, stopped before it began, failed, or
// waiting for a session to be recapped. A
// failed update doesn't stop the chain, so Libby says later sessions still
// add pages. Like the World changes tab's WORLD_UPDATE_FAILED_TEXT, a failed
// update says Libby is aware of it and looking into it (site admins see it on
// /admin/failures) and that the session's recap and transcript are safe. Only
// site admins hear about the retry: Run again, in the session menu or on the
// failures page. That constant speaks of "this session", so the index keeps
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
      writing.stopped
        ? stoppedLine(session(writing.sessionId), writing.stopped)
        : writing.blockedBy
          ? blockedLine(session(writing.sessionId), writing.sessionId, writing.blockedBy, session)
          : writing.stalled
            ? stalledLine(session(writing.sessionId))
            : writing.waitingFor
              ? heldLine(session(writing.sessionId), writing.waitingFor)
              : ["Libby is writing the first pages from ", session(writing.sessionId), " now."],
    );
  }
  if (failed.length) {
    const names = joinParts(failed.map((update) => session(update.sessionId, "world")));
    const safe =
      failed.length === 1
        ? "Its recap and transcript are safe."
        : "Their recaps and transcripts are safe.";
    lines.push(
      writing
        ? ["Libby couldn't add ", ...names, ` to the world. ${AWARE} ${safe}`]
        : [
            "Libby couldn't add ",
            ...names,
            ` to the world, so it has no pages yet. ${AWARE} ${safe} Sessions recapped from here on will still add their pages.`,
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
  const failuresPage = { href: "/admin/failures", label: "failures page" };
  const adminParts: EmptyWorldPart[] = [];
  if (isAdmin && retryable.length) {
    adminParts.push(
      "You can use Run again in ",
      ...(retryable.length === 1
        ? [session(retryable[0]!.sessionId), "'s menu"]
        : ["the menu of ", ...joinParts(retryable.map((update) => session(update.sessionId)))]),
      " or on the ",
      failuresPage,
      ".",
    );
  }
  // The failures page's action for the stop, by its stage, the same label as
  // there. A handled stop was left as it is on purpose, so it says nothing.
  const stop = writing?.stopped;
  if (isAdmin && stop && !stop.handled) {
    adminParts.push(
      ...(adminParts.length ? [" "] : []),
      `You can use ${stop.stage === "needs-recap" ? "Rewrite old recaps" : "Restart this step"} on the `,
      failuresPage,
      ".",
    );
  }
  return { lines, adminLine: adminParts.length ? adminParts : null };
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

// The first session's world update stopped, as /admin/failures lists it
// stuck (getWorldProgress' stalled): nothing picks it back up until it is
// restarted, so like a failed update it says Libby is aware of it and
// looking into it and that the session's recap and transcript are safe, and
// promises no time. The chain writes one session at a time, so only one
// session is ever stalled here.
function stalledLine(session: EmptyWorldPart): EmptyWorldPart[] {
  return [
    "Libby stopped partway through writing the first pages from ",
    session,
    `. ${AWARE} Its recap and transcript are safe.`,
  ];
}

// The chain stopped at the first session before writing anything from it,
// as /admin/failures lists it stuck ("not-started": its job was lost; or
// "needs-recap": it waits for a recap rewrite that nothing is doing).
// Nothing is running, so it claims no progress and promises no time. Like a
// stalled update it says Libby is aware of it and looking into it, unless an
// admin marked the stop handled (left as it is on purpose): then only that
// she is aware. It says the recap and transcript are safe only when the
// session has them, and never the recap of a session that needs a new one:
// rewriting it (the failures page's Rewrite old recaps) replaces it.
function stoppedLine(session: EmptyWorldPart, stop: WorldHeadStop): EmptyWorldPart[] {
  const why = stop.stage === "needs-recap" ? ", which needs a new recap first." : ".";
  const aware = stop.handled ? "Libby is aware of this." : AWARE;
  const hasRecap = stop.hasRecap && stop.stage !== "needs-recap";
  const safe =
    hasRecap && stop.hasTranscript
      ? " Its recap and transcript are safe."
      : stop.hasTranscript
        ? " Its transcript is safe."
        : hasRecap
          ? " Its recap is safe."
          : "";
  return ["Libby stopped before writing the first pages from ", session, `${why} ${aware}${safe}`];
}

// The first session is held until the AI settings are fixed or its provider
// answers; Libby carries on by herself either way (see sessionWaitNotice).
function heldLine(session: EmptyWorldPart, reason: SessionWaitReason): EmptyWorldPart[] {
  const lead = ["Libby can't write the first pages from ", session, " yet"];
  switch (reason) {
    case "billing":
      return [
        "Libby will write the first pages from ",
        session,
        " once a subscription is active for this campaign.",
      ];
    case "billing_queued":
      return ["Libby will write the first pages from ", session, " soon. It's in line."];
    case "recaps_no_model":
      return [
        ...lead,
        ": no model is set up for recaps. Libby will pick it back up as soon as one is.",
      ];
    case "recaps_unreachable":
      return [
        ...lead,
        ": she can't reach the service that adds sessions to the world right now. Libby will keep trying and pick this back up as soon as it answers.",
      ];
    case "recaps_busy":
      return [
        ...lead,
        ": her AI service is busy or answering slowly right now. Libby will keep trying and pick this back up as soon as it answers.",
      ];
    default:
      return [...lead, ". Libby will pick it back up."];
  }
}

// "A", "A and B", "A, B and C".
function joinParts(parts: EmptyWorldPart[]): EmptyWorldPart[] {
  return parts.flatMap((part, index) => {
    if (index === 0) return [part];
    return [index === parts.length - 1 ? " and " : ", ", part];
  });
}
