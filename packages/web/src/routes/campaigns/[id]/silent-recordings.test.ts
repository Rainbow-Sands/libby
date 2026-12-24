import { render } from "svelte/server";
import { expect, it, vi } from "vitest";

// The line under a session with a player's file in which Libby couldn't hear anyone.

vi.mock("$app/state", () => ({ page: { url: new URL("http://localhost/campaigns/c1") } }));

const { default: CampaignPage } = await import("./+page.svelte");

function line(status: string, silentRecordings: Record<string, string>): string | null {
  const { body } = render(CampaignPage, {
    props: {
      data: {
        campaign: {
          id: "c1",
          name: "Mirrorways",
          description: null,
          linked: true,
          members: [],
          sessions: [
            {
              id: "s1",
              title: "The Long Road",
              status,
              startedAt: new Date("2026-12-01T00:00:00Z"),
              waitingFor: null,
              stalled: false,
              worldStalled: false,
              regeneration: null,
              recordingDoubt: null,
              audioKept: null,
            },
          ],
        },
        failures: { s1: "Something went wrong." },
        silentRecordings,
        canIngest: true,
        canManage: false,
        standing: null,
        botInviteUrl: null,
        recorded: true,
        world: { total: 0, counts: {}, openQuests: 0, empty: null },
        characterPages: {},
      } as never,
    },
  });
  const found = /<span class="silent-files[^>]*>(.*?)<\/span>/s.exec(body);
  return found && found[1]!.replace(/<!--.*?-->/g, "");
}

const silent = { s1: "Libby couldn't hear anyone in \u2068Morgan\u2069's recording." };

it("shows it while Libby works and once she is done", () => {
  for (const status of ["transcribing", "done"]) {
    expect(line(status, silent)).toBe(
      "Libby couldn't hear anyone in <bdi>Morgan</bdi>'s recording.",
    );
    expect(line(status, {})).toBeNull();
  }
});

it("leaves a failed session with why it failed", () => {
  expect(line("failed", silent)).toBeNull();
});
