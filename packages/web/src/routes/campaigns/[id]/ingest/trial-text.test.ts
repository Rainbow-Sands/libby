import { render } from "svelte/server";
import { expect, it, vi } from "vitest";

// What the upload page says about the DM's free trial sessions.

vi.mock("$app/forms", () => ({ deserialize: vi.fn() }));

const { default: IngestPage } = await import("./+page.svelte");

function text(trialRemaining: number | null, waits = false): string {
  const { body } = render(IngestPage, {
    props: {
      form: null,
      data: {
        campaign: { id: "c1", name: "Mirrorways", members: [] },
        waits,
        trialRemaining,
      } as never,
    },
  });
  return body
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

it("says an upload uses one, and that a failed session doesn't count", () => {
  expect(text(2)).toContain(
    "The DM has 2 free trial sessions left. This upload uses one when Libby starts working on it. If the session fails, it doesn't count.",
  );
  expect(text(1)).toContain(
    "The DM has 1 free trial session left. This upload uses it when Libby starts working on it. If the session fails, it doesn't count.",
  );
  expect(text(null, true)).not.toContain("free trial session");
});
