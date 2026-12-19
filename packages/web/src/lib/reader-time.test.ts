import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import ReaderTimeRoot from "../test/ReaderTimeRoot.svelte";
import { readerTimeZone } from "./reader-time.svelte.ts";

// The server renders times in the zone from the reader's tz cookie, which the
// root layout passes to setReaderTimeZone, and in UTC without one.
describe("server rendering in the reader's zone", () => {
  const value = "2026-12-20T02:12:00Z"; // Dec 19, 10:42 p.m. in St. John's

  it("writes local time on first paint when the cookie names a zone", () => {
    const { body } = render(ReaderTimeRoot, {
      props: { timeZone: "America/St_Johns", value },
    });
    expect(body).toContain(">Dec 19, 2026, 10:42 p.m.</time>");
    expect(body).toMatch(/<time[^>]*title="[^"]*Newfoundland Standard Time"/);
    expect(body).not.toMatch(/page loads/);
    expect(body).toContain('title="Dec 19, 2026"');
  });

  it("keeps UTC, and says so, without the cookie", () => {
    const { body } = render(ReaderTimeRoot, { props: { timeZone: null, value } });
    expect(body).toContain(">Dec 20, 2026, 2:12 a.m.</time>");
    expect(body).toMatch(
      /Coordinated Universal Time \(your local time appears once the page loads\)/,
    );
    expect(body).toContain('title="Dec 20, 2026"');
  });

  it("never carries one request's zone into the next", () => {
    render(ReaderTimeRoot, { props: { timeZone: "Asia/Tokyo", value } });
    expect(render(ReaderTimeRoot, { props: { timeZone: null, value } }).body).toContain(
      ">Dec 20, 2026, 2:12 a.m.</time>",
    );
    // Outside a render there is no request, so UTC.
    expect(readerTimeZone()).toBe("UTC");
  });
});
