import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, it } from "vitest";
import { askLibby } from "$lib/ask-libby.svelte";
import SpeakersPage from "./+page.svelte";

// Leaving a voice out of a session the world has says, before it is saved,
// that the world pages keep what Libby used from it.

const NOTE =
  "Libby has already added this session to the world, and leaving this voice out doesn't change that. " +
  "Anything she used from it stays on the world pages. You can ask her to correct a page, " +
  "but epic moments and later recaps may still include it.";

let page: object | undefined;

function open(inWorld: boolean, ignored = false) {
  const speaker = {
    label: "speaker:1",
    position: 1,
    talkSeconds: 60,
    turns: [[0, 60]],
    samples: [],
    userId: null,
    guestName: ignored ? null : "Mae",
    ignored,
    suggestion: null,
  };
  const data = {
    campaign: { id: "c1", name: "The Drowned Index", members: [] },
    sessionId: "s1",
    status: "done",
    confirmed: true,
    waits: false,
    inWorld,
    speakers: [speaker],
  };
  page = mount(SpeakersPage, {
    target: document.body,
    props: { data: data as never, form: null },
  });
  flushSync();
}

function choose(value: string) {
  const select = document.querySelector("select")!;
  select.value = value;
  // Svelte asks for the `:checked` option, which happy-dom finds only for inputs.
  const query = select.querySelector.bind(select);
  select.querySelector = ((selector: string) =>
    selector === ":checked" ? query(`option[value="${value}"]`) : query(selector)) as never;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
}

const said = () => document.body.textContent!.replace(/\s+/g, " ").includes(NOTE);

afterEach(async () => {
  if (page) await unmount(page);
  page = undefined;
  askLibby.open = false;
});

it("says it while the voice is being left out, and opens Ask Libby", () => {
  open(true);
  expect(said()).toBe(false);
  choose("ignore");
  expect(said()).toBe(true);
  [...document.querySelectorAll("button")]
    .find((button) => button.textContent === "ask her to correct a page")!
    .click();
  expect(askLibby.open).toBe(true);
  choose("guest");
  expect(said()).toBe(false);
});

it("says nothing when the world doesn't have the session", () => {
  open(false);
  choose("ignore");
  expect(said()).toBe(false);
});

it("says nothing of a voice that is already left out", () => {
  open(true, true);
  expect(said()).toBe(false);
});
