import { render } from "svelte/server";
import { expect, it, vi } from "vitest";

// What a site admin reads below a session that waits for its DM's billing.

const url = new URL("http://localhost/campaigns/c1/sessions/s1");
vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/state", () => ({ page: { url } }));
vi.mock("$app/navigation", () => ({ invalidateAll: vi.fn(), goto: vi.fn() }));

const { default: SessionPage } = await import("./+page.svelte");

const how = (whom: string) =>
  `Give ${whom} credit or free access on the Members page, and Libby will get to this session when its turn comes.`;

function text(
  session: Record<string, unknown>,
  billingAdmin: { why: string | null; dmName: string | null } | null,
) {
  const { body } = render(SessionPage, {
    props: {
      form: null,
      data: {
        session: {
          id: "s1",
          campaignId: "c1",
          title: "The Long Road",
          status: "summarizing",
          startedAt: new Date("2026-12-01T00:00:00Z"),
          endedAt: null,
          recap: null,
          recapSections: null,
          waitingFor: "billing",
          stalled: false,
          worldStalled: false,
          regeneration: null,
          ...session,
        },
        world: { campaignId: "c1", asOf: "s1", pages: [] },
        recapLinks: [],
        canViewDetails: true,
        failedTranscriptions: 0,
        keptTexts: null,
        failedRegeneration: null,
        transcriptGaps: null,
        unusedClips: null,
        roomProgress: null,
        billingLink: null,
        billingAdmin,
        worldChangeCount: null,
        sequence: null,
        preview: { title: "t", description: "d" },
        user: null,
      } as never,
    },
  });
  return body
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
}

const WHY = "Morgan's credit has run out.";
const KNOWN = { why: WHY, dmName: "Morgan" };

it.each([
  ["a first recap", {}],
  [
    "a regeneration",
    {
      status: "done",
      recap: "They walked.",
      regeneration: { kind: "inference", step: "summarizing", startedAt: new Date() },
    },
  ],
])("says once why %s waits, and how to end it", (_case, session) => {
  expect(text(session, KNOWN).split(`${WHY} ${how("them")}`)).toHaveLength(2);
  // Without a reason nobody was named yet.
  expect(text(session, { why: null, dmName: "Morgan" })).toContain(how("Morgan"));
  expect(text(session, { why: null, dmName: null })).toContain(how("the DM"));
});

it("says nothing to others, or once it waits for something else", () => {
  expect(text({}, null)).not.toContain("Members page");
  expect(text({ waitingFor: null }, KNOWN)).not.toContain("Members page");
  for (const status of ["summarizing", "recording", "done"]) {
    const held = { status, waitingFor: "recaps_no_model" };
    expect(text(held, KNOWN)).not.toContain("Members page");
  }
});
