import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import GmNotes from "./GmNotes.svelte";

describe("GmNotes", () => {
  it("labels each note as the GM's, out of character, and links its time", () => {
    const { body } = render(GmNotes, {
      props: { notes: [{ text: "The brass key opens the Abbess vault.", at: "0:25:14" }] },
    });
    expect(body).toContain("GM's notes");
    expect(body).toContain(
      "Said out of character at the table. The characters don't know this yet.",
    );
    expect(body).toMatch(/GM's note<\/span>\s*The brass key opens the Abbess vault\./);
    expect(body).toContain('href="?tab=transcript#at-1514"');
  });

  it("shows nothing when there are no notes, as in recaps from before them", () => {
    expect(render(GmNotes, { props: { notes: [] } }).body).not.toContain("GM's notes");
  });
});
