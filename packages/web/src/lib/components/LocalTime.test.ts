import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import LocalTime from "./LocalTime.svelte";

// What the server sends: it can't know the reader's zone, so UTC, in the same
// format the browser will use, inside a <time datetime>.
describe("LocalTime on the server", () => {
  const value = new Date("2026-12-20T02:12:00Z");

  it("renders UTC with the ISO value and says so in the title", () => {
    const { body } = render(LocalTime, { props: { value } });
    expect(body).toContain('datetime="2026-12-20T02:12:00.000Z"');
    expect(body).toContain(">Dec 20, 2026, 2:12 a.m.</time>");
    expect(body).toMatch(
      /title="[^"]*Coordinated Universal Time \(your local time appears once the page loads\)"/,
    );
  });

  it("takes a preset format or a page's own wording", () => {
    expect(render(LocalTime, { props: { value, format: "dayMonth" } }).body).toContain(
      ">Dec 20</time>",
    );
    const { body } = render(LocalTime, {
      props: {
        value,
        format: (date: Date, zone: string | undefined) => `${zone}:${date.getTime()}`,
      },
    });
    expect(body).toContain(`>UTC:${value.getTime()}</time>`);
  });

  it("puts a page's class on the <time>", () => {
    expect(render(LocalTime, { props: { value, class: "when" } }).body).toMatch(
      /<time class="local-time when[^"]*"/,
    );
  });
});
