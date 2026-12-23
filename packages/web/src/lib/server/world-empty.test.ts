import type { WorldProgress } from "@rainbot/db";
import { describe, expect, it, vi } from "vitest";
import type { BillingWaitLink } from "$lib/billing";
import type { EmptyWorldPart } from "./world-empty.ts";

vi.mock("$lib/server/billing", () => ({ billing: null }));
const { emptyWorldNote, worldHoldNote } = await import("./world-empty.ts");

const numbers = new Map([
  ["s1", 1],
  ["s2", 2],
  ["s3", 3],
]);
const KEPT = { hasRecap: true, hasTranscript: true };
const idle: WorldProgress = {
  writing: null,
  failed: [],
  unfinishedSessionId: null,
  unfinishedWaitsForBilling: false,
  billingHold: null,
};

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
  options: {
    isAdmin?: boolean;
    sessions?: Map<string, number>;
    billingLink?: BillingWaitLink;
  } = {},
) {
  const result = emptyWorldNote({
    progress: { ...idle, ...progress },
    numbers: options.sessions ?? numbers,
    isAdmin: options.isAdmin ?? false,
    billingLink: options.billingLink ?? null,
  });
  return { lines: result.lines.map(text), admin: text(result.adminLine) };
}

// A failed session a later one has passed.
const passed = (sessionId: string, kept = KEPT) => ({
  sessionId,
  retry: "later-sessions" as const,
  kept,
});

// A chain stopped before writing anything from Session 1 (getWorldProgress' stopped).
function stopped(
  {
    hasRecap = true,
    hasTranscript = true,
    ...stop
  }: Partial<NonNullable<NonNullable<WorldProgress["writing"]>["stopped"]>> &
    Partial<typeof KEPT> = {},
  blockedBy: NonNullable<WorldProgress["writing"]>["blockedBy"] = null,
): Partial<WorldProgress> {
  return {
    writing: {
      sessionId: "s1",
      waitingFor: null,
      stalled: false,
      blockedBy,
      stopped: {
        stage: "not-started",
        handled: false,
        ...stop,
      },
      kept: { hasRecap, hasTranscript },
    },
  };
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
        writing: {
          sessionId: "s1",
          waitingFor: null,
          stalled: false,
          stopped: null,
          kept: KEPT,
          blockedBy: null,
        },
        unfinishedSessionId: "s2",
      }).lines,
    ).toEqual(["Libby is writing the first pages from [Session 1](s1) now."]);
  });

  it("says Libby is writing the first pages only when nothing holds up the chain", () => {
    expect(
      note({
        writing: {
          sessionId: "s1",
          waitingFor: null,
          stalled: false,
          stopped: null,
          kept: KEPT,
          blockedBy: null,
        },
      }).lines[0],
    ).toContain("now.");
    const blocked = note({
      writing: {
        sessionId: "s1",
        waitingFor: null,
        stalled: false,
        stopped: null,
        kept: KEPT,
        blockedBy: { sessionId: "s2", reason: "active-run", waitsForBilling: false },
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
          stopped: null,
          kept: KEPT,
          blockedBy: { sessionId: "s2", reason: "active-run", waitsForBilling: false },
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
          stopped: null,
          kept: KEPT,
          blockedBy: { sessionId: "s1", reason: "active-run", waitsForBilling: false },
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
          stopped: null,
          kept: KEPT,
          blockedBy: { sessionId: "s1", reason: "needs-recap", waitsForBilling: false },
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
          stopped: null,
          kept: KEPT,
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
          stopped: null,
          kept: KEPT,
          blockedBy: null,
        },
      }).lines[0],
    ).toContain("can't reach the service that adds sessions to the world");
    expect(
      note({
        writing: {
          sessionId: "s1",
          waitingFor: "storage_unreachable",
          stalled: false,
          stopped: null,
          kept: KEPT,
          blockedBy: null,
        },
      }).lines,
    ).toEqual([
      "Libby can't write the first pages from [Session 1](s1) yet: she can't get to its notes right now. She'll keep trying and write them as soon as she can.",
    ]);
    expect(
      note({
        writing: {
          sessionId: "s1",
          waitingFor: "recaps_busy",
          stalled: false,
          stopped: null,
          kept: KEPT,
          blockedBy: null,
        },
      }).lines[0],
    ).toContain("busy or answering slowly right now");
  });

  it("says Libby stopped partway through a stalled first session, never that she picks it back up", () => {
    const [line] = note({
      writing: {
        sessionId: "s1",
        waitingFor: null,
        stalled: true,
        stopped: null,
        kept: KEPT,
        blockedBy: null,
      },
    }).lines;
    expect(line).toBe(
      "Libby stopped partway through writing the first pages from [Session 1](s1). Libby is aware of this and looking into it. Its recap and transcript are safe.",
    );
    expect(line).not.toMatch(/pick (it|this) back up|now\.|minute|hour/i);
    const kept = { hasRecap: false, hasTranscript: false };
    const { writing } = stopped();
    expect(note({ writing: { ...writing!, stalled: true, stopped: null, kept } }).lines[0]).toMatch(
      /looking into it\.$/,
    );
  });

  it("says a failed session didn't make it in, that Libby is aware of it, and that its recap and transcript are safe", () => {
    const { lines, admin } = note({
      failed: [{ sessionId: "s1", retry: "available", kept: KEPT }],
    });
    expect(lines).toEqual([
      "Libby couldn't add [Session 1](s1?tab=world) to the world, so it has no pages yet. Libby is aware of this and looking into it. Its recap and transcript are safe. Sessions recapped from here on will still add their pages.",
    ]);
    // Says the same as the World changes tab, and offers the DM no retry.
    expect(lines.join(" ")).not.toMatch(/next session|notified|told|retry|Run again/i);
    expect(admin).toBeNull();
  });

  it("tells site admins they can Run again from the session menu or the failures page", () => {
    expect(
      note({ failed: [{ sessionId: "s1", retry: "available", kept: KEPT }] }, { isAdmin: true })
        .admin,
    ).toBe(
      "You can use Run again in [Session 1](s1)'s menu or on the [failures page](/admin/failures).",
    );
    expect(
      note(
        {
          failed: [
            { sessionId: "s1", retry: "available", kept: KEPT },
            { sessionId: "s2", retry: "available", kept: KEPT },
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
        writing: {
          sessionId: "s1",
          waitingFor,
          stalled: false,
          stopped: null,
          kept: KEPT,
          blockedBy: null,
        },
      }).lines;
      expect(line).toContain("Libby will");
      expect(line).not.toMatch(/She'll/);
    }
  });

  it("offers admins no retry the session menu won't have", () => {
    expect(
      note(
        { failed: [{ sessionId: "s1", retry: "session-unfinished", kept: KEPT }] },
        { isAdmin: true },
      ).admin,
    ).toBeNull();
  });

  describe("a failed session a later one has passed", () => {
    const transcriptOnly = { hasRecap: false, hasTranscript: true };
    const nothing = { hasRecap: false, hasTranscript: false };

    it("says Libby can't add it any more, not that she is looking into it", () => {
      expect(note({ failed: [passed("s1")] }, { isAdmin: true })).toEqual({
        lines: [
          "The world has no pages yet. Libby couldn't add [Session 1](s1?tab=world), and a later session has been added since, so she can't add it any more. Its recap and transcript are safe. Sessions recapped from here on can still add pages.",
        ],
        admin: null,
      });
    });

    it("calls safe only what every session named has", () => {
      const line = (...kept: (typeof KEPT)[]) =>
        note({ failed: kept.map((each, index) => passed(`s${index + 1}`, each)) }).lines[0];
      expect(line(KEPT, KEPT)).toBe(
        "The world has no pages yet. Libby couldn't add [Session 1](s1?tab=world) and [Session 2](s2?tab=world), and a later session has been added since, so she can't add them any more. Their recaps and transcripts are safe. Sessions recapped from here on can still add pages.",
      );
      expect(line(KEPT, transcriptOnly)).toContain("any more. Their transcripts are safe. Sess");
      expect(line(KEPT, nothing)).toContain("any more. Sessions recapped");
      expect(line(nothing)).toContain("any more. Sessions recapped");
    });

    it("stands below what Libby is doing, and apart from one she can still add", () => {
      const short =
        "Libby couldn't add [Session 1](s1?tab=world) to the world, and a later session has been added since, so she can't add it any more. Its recap and transcript are safe.";
      const { writing } = stopped();
      expect(
        note({ writing: { ...writing!, sessionId: "s3", stopped: null }, failed: [passed("s1")] })
          .lines,
      ).toEqual(["Libby is writing the first pages from [Session 3](s3) now.", short]);
      expect(
        note({
          failed: [passed("s1"), { sessionId: "s3", retry: "available", kept: transcriptOnly }],
        }).lines,
      ).toEqual([
        "Libby couldn't add [Session 3](s3?tab=world) to the world, so it has no pages yet. Libby is aware of this and looking into it. Its transcript is safe. Sessions recapped from here on will still add their pages.",
        short,
      ]);
    });
  });

  it("names a failed session beside the one being written", () => {
    expect(
      note({
        writing: {
          sessionId: "s2",
          waitingFor: null,
          stalled: false,
          stopped: null,
          kept: KEPT,
          blockedBy: null,
        },
        failed: [{ sessionId: "s1", retry: "available", kept: KEPT }],
      }).lines,
    ).toEqual([
      "Libby is writing the first pages from [Session 2](s2) now.",
      "Libby couldn't add [Session 1](s1?tab=world) to the world. Libby is aware of this and looking into it. Its recap and transcript are safe.",
    ]);
  });
  describe("a chain stopped before its first pages", () => {
    it("says Libby stopped when the chain's job was lost, not that she is writing", () => {
      expect(note(stopped(), { isAdmin: true })).toEqual({
        lines: [
          "Libby stopped before writing the first pages from [Session 1](s1). Libby is aware of this and looking into it. Its recap and transcript are safe.",
        ],
        admin: "You can use Restart this step on the [failures page](/admin/failures).",
      });
      expect(note(stopped()).admin).toBeNull();
    });

    it("says a session from before ledgers needs a new recap, and claims only what it has is safe", () => {
      const needsRecap = stopped(
        { stage: "needs-recap", hasRecap: false },
        { sessionId: "s1", reason: "needs-recap", waitsForBilling: false },
      );
      expect(note(needsRecap, { isAdmin: true })).toEqual({
        lines: [
          "Libby stopped before writing the first pages from [Session 1](s1), which needs a new recap first. Libby is aware of this and looking into it. Its transcript is safe.",
        ],
        admin: "You can use Rewrite old recaps on the [failures page](/admin/failures).",
      });
      // An old recap the rewrite will replace is not called safe (the stop
      // world-head-stop.db.test.ts reads for a legacy recap: hasRecap true).
      expect(note(stopped({ stage: "needs-recap" })).lines[0]).toMatch(/Its transcript is safe\.$/);
      expect(note(stopped({ hasTranscript: false })).lines[0]).toMatch(/Its recap is safe\.$/);
      expect(note(stopped({ hasRecap: false, hasTranscript: false })).lines[0]).toMatch(
        /looking into it\.$/,
      );
    });

    it("says only that Libby is aware once an admin marked the stop handled", () => {
      expect(
        note(stopped({ stage: "needs-recap", handled: true, hasRecap: false }), { isAdmin: true }),
      ).toEqual({
        lines: [
          "Libby stopped before writing the first pages from [Session 1](s1), which needs a new recap first. Libby is aware of this. Its transcript is safe.",
        ],
        admin: null,
      });
    });

    it("offers admins both a failed update's Run again and the stop's restart", () => {
      expect(
        note(
          {
            ...stopped(),
            writing: { ...stopped().writing!, sessionId: "s2" },
            failed: [{ sessionId: "s1", retry: "available", kept: KEPT }],
          },
          { isAdmin: true },
        ).admin,
      ).toBe(
        "You can use Run again in [Session 1](s1)'s menu or on the [failures page](/admin/failures). You can use Restart this step on the [failures page](/admin/failures).",
      );
    });
  });
});

const blocked = (sessionId: string, by: string, reason: "active-run" | "needs-recap") => ({
  writing: {
    sessionId,
    waitingFor: null,
    stalled: false,
    stopped: null,
    kept: KEPT,
    blockedBy: { sessionId: by, reason, waitsForBilling: true },
  },
});

describe("a world that waits for a subscription", () => {
  const billingLink = { href: "/run-a-game", label: "Subscribe" };
  it.each([
    [
      "an earlier session's recap",
      blocked("s3", "s2", "active-run"),
      "Libby will write the first pages from [Session 3](s3) once [Session 2](s2) is recapped. That recap waits until a subscription is active for this campaign.",
    ],
    [
      "the only recap so far",
      { unfinishedSessionId: "s2", unfinishedWaitsForBilling: true },
      "The world fills in as sessions are recapped. Its first pages appear once [Session 2](s2) is recapped, and that recap waits until a subscription is active for this campaign.",
    ],
    [
      "an old session's recap rewrite",
      blocked("s2", "s2", "needs-recap"),
      "Libby will write the first pages from [Session 2](s2) once she has rewritten its recap. That waits until a subscription is active for this campaign.",
    ],
    [
      "that rewrite once it has started",
      blocked("s2", "s2", "active-run"),
      "Libby will write the first pages from [Session 2](s2) once she has rewritten its recap. That waits until a subscription is active for this campaign.",
    ],
    [
      "its first session's turn",
      {
        writing: {
          ...blocked("s1", "s1", "active-run").writing,
          blockedBy: null,
          waitingFor: "billing" as const,
        },
      },
      "Libby will write the first pages from [Session 1](s1) once a subscription is active for this campaign.",
    ],
  ])("says so for %s, and links to where to get one", (_, progress, words) => {
    expect(note(progress).lines).toEqual([words]);
    expect(note(progress, { billingLink }).lines).toEqual([`${words} [Subscribe](/run-a-game)`]);
  });

  it("notes above the pages which session waits, and that later ones follow it", () => {
    const hold = (laterSessions: boolean | null, link: typeof billingLink | null = null) =>
      worldHoldNote({
        progress: {
          ...idle,
          billingHold: laterSessions === null ? null : { sessionId: "s2", laterSessions },
        },
        numbers,
        billingLink: link,
      })?.lines.map(text);
    expect(hold(null)).toBeUndefined();
    expect(hold(false, billingLink)).toEqual([
      "Libby will add [Session 2](s2) to the world once a subscription is active for this campaign. [Subscribe](/run-a-game)",
    ]);
    expect(hold(true)).toEqual([
      "Libby will add [Session 2](s2) to the world once a subscription is active for this campaign. The sessions after it wait their turn, because she writes the world in order.",
    ]);
  });
});
