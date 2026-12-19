import type { WorldProgress } from "@rainbot/db";
import { describe, expect, it } from "vitest";
import { emptyWorldNote, type EmptyWorldPart } from "./world-empty.ts";

const numbers = new Map([
  ["s1", 1],
  ["s2", 2],
  ["s3", 3],
]);
const idle: WorldProgress = { writing: null, failed: [], unfinishedSessionId: null };

// Reads parts as the page shows them, a session link as [label](id).
function text(line: EmptyWorldPart[] | null): string | null {
  if (!line) return null;
  return line
    .map((part) =>
      typeof part === "string"
        ? part
        : "href" in part
          ? `[${part.label}](${part.href})`
          : `[${part.label}](${part.sessionId}${part.tab ? `?tab=${part.tab}` : ""})`,
    )
    .join("");
}

function note(
  progress: Partial<WorldProgress>,
  options: { isAdmin?: boolean; sessions?: Map<string, number> } = {},
) {
  const result = emptyWorldNote({
    progress: { ...idle, ...progress },
    numbers: options.sessions ?? numbers,
    isAdmin: options.isAdmin ?? false,
  });
  return { lines: result.lines.map(text), admin: text(result.adminLine) };
}

describe("emptyWorldNote", () => {
  it("tells a brand-new campaign its first session fills the world", () => {
    expect(note({}, { sessions: new Map() })).toEqual({
      lines: [
        "The world fills in as sessions are recapped. Its first pages appear after the first session finishes.",
      ],
      admin: null,
    });
  });

  it("waits for the next session when every session so far is settled without pages", () => {
    expect(note({}).lines).toEqual([
      "The world fills in as sessions are recapped. Its first pages appear after the next session finishes.",
    ]);
  });

  it("names the session still being recorded or recapped", () => {
    expect(note({ unfinishedSessionId: "s3" }).lines).toEqual([
      "The world fills in as sessions are recapped. Its first pages appear once [Session 3](s3) is recapped.",
    ]);
  });

  it("says Libby is writing the first pages now", () => {
    expect(
      note({
        writing: { sessionId: "s1", waitingFor: null, stalled: false, blockedBy: null },
        unfinishedSessionId: "s2",
      }).lines,
    ).toEqual(["Libby is writing the first pages from [Session 1](s1) now."]);
  });

  it("says Libby is writing the first pages only when nothing holds up the chain", () => {
    expect(
      note({ writing: { sessionId: "s1", waitingFor: null, stalled: false, blockedBy: null } })
        .lines[0],
    ).toContain("now.");
    const blocked = note({
      writing: {
        sessionId: "s1",
        waitingFor: null,
        stalled: false,
        blockedBy: { sessionId: "s2", reason: "active-run" },
      },
    }).lines;
    expect(blocked.join(" ")).not.toContain("now.");
  });

  it("waits for a later session being recorded or recapped, which holds up the whole chain", () => {
    expect(
      note({
        writing: {
          sessionId: "s1",
          waitingFor: null,
          stalled: false,
          blockedBy: { sessionId: "s2", reason: "active-run" },
        },
        unfinishedSessionId: "s2",
      }).lines,
    ).toEqual([
      "Libby will write the first pages from [Session 1](s1) once [Session 2](s2) is recapped.",
    ]);
  });

  it("waits for the first session's own recap rewrite", () => {
    expect(
      note({
        writing: {
          sessionId: "s1",
          waitingFor: null,
          stalled: false,
          blockedBy: { sessionId: "s1", reason: "active-run" },
        },
      }).lines,
    ).toEqual([
      "Libby will write the first pages from [Session 1](s1) once she finishes its recap.",
    ]);
  });

  it("waits for a session from before ledgers to be recapped", () => {
    expect(
      note({
        writing: {
          sessionId: "s1",
          waitingFor: "recaps_no_model",
          stalled: false,
          blockedBy: { sessionId: "s1", reason: "needs-recap" },
        },
      }).lines,
    ).toEqual([
      "Libby needs a recap of [Session 1](s1) before she can write the first pages from it.",
    ]);
  });

  it("says why the first pages are on hold and that Libby carries on by herself", () => {
    expect(
      note({
        writing: {
          sessionId: "s1",
          waitingFor: "recaps_no_model",
          stalled: false,
          blockedBy: null,
        },
      }).lines,
    ).toEqual([
      "Libby can't write the first pages from [Session 1](s1) yet: no model is set up for recaps. Libby will pick it back up as soon as one is.",
    ]);
    expect(
      note({
        writing: {
          sessionId: "s1",
          waitingFor: "recaps_unreachable",
          stalled: false,
          blockedBy: null,
        },
      }).lines[0],
    ).toContain("can't reach the service that adds sessions to the world");
    expect(
      note({
        writing: { sessionId: "s1", waitingFor: "recaps_busy", stalled: false, blockedBy: null },
      }).lines[0],
    ).toContain("busy or answering slowly right now");
  });

  it("says Libby stopped partway through a stalled first session, never that she picks it back up", () => {
    const [line] = note({
      writing: { sessionId: "s1", waitingFor: null, stalled: true, blockedBy: null },
    }).lines;
    expect(line).toBe(
      "Libby stopped partway through writing the first pages from [Session 1](s1). Libby is aware of this and looking into it. Its recap and transcript are safe.",
    );
    expect(line).not.toMatch(/pick (it|this) back up|now\.|minute|hour/i);
  });

  it("says a failed session didn't make it in, that Libby is aware of it, and that its recap and transcript are safe", () => {
    const { lines, admin } = note({ failed: [{ sessionId: "s1", retry: "available" }] });
    expect(lines).toEqual([
      "Libby couldn't add [Session 1](s1?tab=world) to the world, so it has no pages yet. Libby is aware of this and looking into it. Its recap and transcript are safe. Sessions recapped from here on will still add their pages.",
    ]);
    // Says the same as the World changes tab, and offers the DM no retry.
    expect(lines.join(" ")).not.toMatch(/next session|notified|told|retry|Run again/i);
    expect(admin).toBeNull();
  });

  it("tells site admins they can Run again from the session menu or the failures page", () => {
    expect(
      note({ failed: [{ sessionId: "s1", retry: "available" }] }, { isAdmin: true }).admin,
    ).toBe(
      "You can use Run again in [Session 1](s1)'s menu or on the [failures page](/admin/failures).",
    );
    expect(
      note(
        {
          failed: [
            { sessionId: "s1", retry: "available" },
            { sessionId: "s2", retry: "available" },
          ],
        },
        { isAdmin: true },
      ),
    ).toEqual({
      lines: [
        "Libby couldn't add [Session 1](s1?tab=world) and [Session 2](s2?tab=world) to the world, so it has no pages yet. Libby is aware of this and looking into it. Their recaps and transcripts are safe. Sessions recapped from here on will still add their pages.",
      ],
      admin:
        "You can use Run again in the menu of [Session 1](s1) and [Session 2](s2) or on the [failures page](/admin/failures).",
    });
  });

  it("never says She'll in a held line", () => {
    for (const waitingFor of ["recaps_no_model", "recaps_unreachable", "recaps_busy"] as const) {
      const [line] = note({
        writing: { sessionId: "s1", waitingFor, stalled: false, blockedBy: null },
      }).lines;
      expect(line).toContain("Libby will");
      expect(line).not.toMatch(/She'll/);
    }
  });

  it("offers admins no retry the session menu won't have", () => {
    expect(
      note({ failed: [{ sessionId: "s1", retry: "session-unfinished" }] }, { isAdmin: true }).admin,
    ).toBeNull();
  });

  it("names a failed session beside the one being written", () => {
    expect(
      note({
        writing: { sessionId: "s2", waitingFor: null, stalled: false, blockedBy: null },
        failed: [{ sessionId: "s1", retry: "available" }],
      }).lines,
    ).toEqual([
      "Libby is writing the first pages from [Session 2](s2) now.",
      "Libby couldn't add [Session 1](s1?tab=world) to the world. Libby is aware of this and looking into it. Its recap and transcript are safe.",
    ]);
  });
});
