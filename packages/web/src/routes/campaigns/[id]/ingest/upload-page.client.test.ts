import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import IngestPage from "./+page.svelte";

vi.mock("$app/forms", () => ({ enhance: () => ({}), deserialize: JSON.parse }));

// The upload page asks what a file holds before it sends hours of it, and says
// which files a saved session is missing.

class FakeRequest extends EventTarget {
  static sent: FakeRequest[] = [];
  status = 0;
  responseText = "";
  response: unknown = null;
  responseType = "";
  upload = new EventTarget();
  body: unknown;
  open() {}
  setRequestHeader() {}
  send(body: unknown) {
    this.body = body;
    FakeRequest.sent.push(this);
  }
}

let page: object | undefined;
const MAE = { id: "u1", username: "Mae", characterName: null };
const TOBIN = { id: "u2", username: "Tobin", characterName: null };
// What the server says about who is in the campaign now.
let answerSpeakers: () => Promise<Response>;

beforeEach(() => {
  FakeRequest.sent = [];
  answerSpeakers = async () => Response.json({ members: [MAE, TOBIN] });
  vi.stubGlobal("fetch", () => answerSpeakers());
  vi.stubGlobal("XMLHttpRequest", FakeRequest);
  const data = {
    campaign: {
      id: "c1",
      name: "The Drowned Index",
      members: [MAE, TOBIN],
    },
    waits: false,
    trialRemaining: null,
  };
  page = mount(IngestPage, {
    target: document.body,
    props: { data: data as never, form: null },
  });
  flushSync();
});

afterEach(async () => {
  if (page) await unmount(page);
  page = undefined;
  vi.unstubAllGlobals();
});

function choose(name: string, content: string) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const chosen = new DataTransfer();
  chosen.items.add(new File([content], name));
  input.files = chosen.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
}

function submit() {
  document
    .querySelector("form")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

const alertText = () =>
  document.querySelector('[role="alert"]')?.textContent!.replace(/\s+/g, " ").trim();

function openTracks() {
  [...document.querySelectorAll("button")]
    .find((button) => button.textContent === "A file per player")!
    .click();
  flushSync();
}

it("turns down a file that is no recording before sending it, and keeps it chosen", async () => {
  choose("notes.txt", "The party met at the inn.");
  submit();
  await vi.waitFor(() =>
    expect(alertText()).toBe(
      "notes.txt isn't a recording Libby can read. Try exporting it as MP3 or WAV.",
    ),
  );
  expect(FakeRequest.sent).toHaveLength(0);
  expect(document.querySelector(".drop b")!.textContent).toBe("notes.txt");
});

it("sends a recording whose name says nothing", async () => {
  choose("memo", "OggS\0sound");
  submit();
  await vi.waitFor(() => expect(FakeRequest.sent).toHaveLength(1));
  expect((FakeRequest.sent[0]!.body as File).name).toBe("memo");
  expect(alertText()).toBeUndefined();
});

it("announces the files a saved session is missing, also two of one name", async () => {
  openTracks();
  choose("1.ogg", "OggS\0sound");
  submit();
  await vi.waitFor(() => expect(FakeRequest.sent).toHaveLength(1));
  const request = FakeRequest.sent[0]!;
  const url = "/campaigns/c1/sessions/s1";
  request.status = 200;
  request.responseText = JSON.stringify({
    type: "success",
    status: 200,
    data: { saved: { url, unused: ["1.ogg is empty.", "1.ogg is empty."] } },
  });
  request.dispatchEvent(new Event("load"));
  await vi.waitFor(() =>
    expect(alertText()).toBe(
      "Libby saved the session without these files: 1.ogg is empty.1.ogg is empty. Open the session",
    ),
  );
  expect(document.querySelector('[role="alert"] a')!.getAttribute("href")).toBe(url);
  expect(document.querySelector("form")).toBeNull();
});

it("asks for another speaker before sending when the one chosen left", async () => {
  openTracks();
  choose("1.ogg", "OggS\0sound");
  answerSpeakers = async () => Response.json({ members: [TOBIN] });
  submit();
  await vi.waitFor(() =>
    expect(alertText()).toBe(
      "The speaker chosen for 1.ogg is no longer in this campaign. Choose another speaker and try again.",
    ),
  );
  expect(FakeRequest.sent).toHaveLength(0);
  // Nobody else is put in their place, and the file is still chosen.
  const select = document.querySelector("select")!;
  expect([...select.options].map(({ value, text, disabled }) => [value, text, disabled])).toEqual([
    ["", "Choose a speaker", true],
    ["u2", "Tobin", false],
  ]);
  expect(select.value).toBe("");
  // The browser sends nothing before somebody is chosen.
  expect(select.checkValidity()).toBe(false);
  expect(document.querySelector<HTMLInputElement>('input[type="file"]')!.files![0]!.name).toBe(
    "1.ogg",
  );
});

it.each(["room", "tracks"])(
  "sends nothing for someone who may not upload here any more (%s)",
  async (mode) => {
    if (mode === "tracks") openTracks();
    choose("1.ogg", "OggS\0sound");
    const message = "You are not a member of this campaign.";
    answerSpeakers = async () => Response.json({ message }, { status: 403 });
    submit();
    await vi.waitFor(() => expect(alertText()).toBe(message));
    expect(FakeRequest.sent).toHaveLength(0);
  },
);

it.each([
  ["doesn't answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["fails", async () => Response.json({ message: "Internal Error" }, { status: 500 })],
])("sends the recordings when the server %s about the speakers", async (_how, answer) => {
  openTracks();
  choose("1.ogg", "OggS\0sound");
  answerSpeakers = answer;
  submit();
  await vi.waitFor(() => expect(FakeRequest.sent).toHaveLength(1));
  expect((FakeRequest.sent[0]!.body as FormData).get("userId")).toBe("u1");
});
