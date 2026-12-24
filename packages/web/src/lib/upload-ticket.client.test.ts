import { beforeEach, expect, it } from "vitest";
import { uploadTicket } from "./upload-ticket.ts";

// The name a browser gives an upload. The upload page's tests check how it is used.

const file = new File(["OggS"], "table.ogg", { lastModified: 1 });
const ticket = (campaign: string) => uploadTicket(campaign, [file], ["2026-12-23"]);

beforeEach(() => localStorage.clear());

it("names the same files anew for another campaign", () => {
  const first = ticket("c1");
  first.sending();
  expect(ticket("c1")).toMatchObject({ id: first.id, sentBefore: true });
  const other = ticket("c2");
  expect(other.id).not.toBe(first.id);
  expect(other.sentBefore).toBe(false);
});

it.each(["{", "7", "null", "{}"])(
  "gives a new name when it can't read the one kept: %s",
  (kept) => {
    ticket("c3").sending();
    const [key] = Object.keys(localStorage);
    // As after a reload, when only the browser's storage is left.
    localStorage.clear();
    localStorage.setItem(key!.replace("c3", "c4"), kept);
    const next = ticket("c4");
    expect(next.id).toMatch(/^[0-9a-f]{32}$/);
    next.sending();
    expect(ticket("c4").id).toBe(next.id);
  },
);
