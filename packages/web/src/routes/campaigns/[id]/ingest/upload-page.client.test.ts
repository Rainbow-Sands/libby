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
  url = "";
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  send(body: unknown) {
    this.body = body;
    FakeRequest.sent.push(this);
  }
}

let page: object | undefined;
let open: (canDelete?: boolean, waits?: boolean) => void;
const MAE = { id: "u1", username: "Mae", characterName: null };
const TOBIN = { id: "u2", username: "Tobin", characterName: null };
// What the server says became of an upload, and which it was asked about.
let fate: () => Promise<Response>;
let asked: string[] = [];
// What the server says about who is in the campaign now.
let answerSpeakers: () => Promise<Response>;

beforeEach(() => {
  FakeRequest.sent = [];
  answerSpeakers = async () => Response.json({ members: [MAE, TOBIN] });
  localStorage.clear();
  asked = [];
  fate = async () => Response.json({ state: "none" });
  vi.stubGlobal("fetch", (url: string) => {
    if (url.endsWith("/speakers")) return answerSpeakers();
    asked.push(url);
    return fate();
  });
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
  open = (canDelete = true, waits = false) => {
    page = mount(IngestPage, {
      target: document.body,
      props: { data: { ...data, canDelete, waits } as never, form: null },
    });
    flushSync();
  };
  open();
});
// What a reload does, but for the names this page keeps in memory.
async function reopen(canDelete?: boolean) {
  await unmount(page!);
  open(canDelete);
}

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

const submitLabel = () => document.querySelector('button[type="submit"]')!.textContent;

function openTracks() {
  [...document.querySelectorAll("button")]
    .find((button) => button.textContent === "A file per player")!
    .click();
  flushSync();
}

it("counts the DM and the players among the people talking", () => {
  const options = [...document.querySelector("select")!.options].map(({ text }) => text);
  expect(options.slice(0, 3)).toEqual([
    "Just 1",
    "About 2 (DM + 1 player)",
    "About 3 (DM + 2 players)",
  ]);
});

it.each([
  ["Upload and transcribe", false],
  ["Upload", true],
])("offers '%s' on both forms when waiting for a subscription is %s", async (label, waits) => {
  await unmount(page!);
  open(true, waits);
  expect(submitLabel()).toBe(label);
  openTracks();
  expect(submitLabel()).toBe(label);
});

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
  ["isn't sure", async () => Response.json({ message: "Not Found" }, { status: 404 })],
])("sends the recordings when the server %s about the speakers", async (_how, speakersAnswer) => {
  openTracks();
  choose("1.ogg", "OggS\0sound");
  answerSpeakers = speakersAnswer;
  submit();
  await vi.waitFor(() => expect(FakeRequest.sent).toHaveLength(1));
  expect((FakeRequest.sent[0]!.body as FormData).get("userId")).toBe("u1");
});

const PENDING =
  "Libby saved the upload, but can't add the session yet. It will appear in the campaign once she can, so you don't need to upload it again.";
const INTERRUPTED =
  "The upload was interrupted before Libby had all of it. Check your connection and try again.";
const NOT_SAVED =
  "Libby couldn't save the upload and is looking into it. Nothing was added to the campaign, so please try again in a moment.";

// Sends the chosen file, and resolves with the request.
async function sending(count = 1): Promise<FakeRequest> {
  submit();
  await vi.waitFor(() => expect(FakeRequest.sent).toHaveLength(count));
  return FakeRequest.sent.at(-1)!;
}
function answer(request: FakeRequest, status: number, body: unknown) {
  request.status = status;
  request.responseText = typeof body === "string" ? body : JSON.stringify(body);
  request.dispatchEvent(new Event("load"));
}
const uploadName = ({ url }: FakeRequest) =>
  new URL(url, "http://localhost").searchParams.get("upload");
const fileKept = () => document.querySelector(".drop b")?.textContent;

it("says that the session follows when it can't be added yet", async () => {
  choose("table.ogg", "OggS\0sound");
  answer(await sending(), 202, { pending: true });
  await vi.waitFor(() => expect(alertText()).toBe(`${PENDING} Back to The Drowned Index`));
  expect(document.querySelector('[role="alert"] a')!.getAttribute("href")).toBe("/campaigns/c1");
  expect(document.querySelector("form")).toBeNull();
});

it("says that the session of several files follows, and what it won't have", async () => {
  openTracks();
  choose("1.ogg", "OggS\0sound");
  const data = { pending: { unused: ["2.ogg is empty."] } };
  answer(await sending(), 200, { type: "success", status: 200, data });
  await vi.waitFor(() => expect(alertText()).toContain(`${PENDING} 2.ogg is empty.`));
});

it.each([
  [
    "the connection was cut",
    INTERRUPTED,
    (request: FakeRequest) => request.dispatchEvent(new Event("error")),
  ],
  [
    "Libby failed in a way she didn't expect",
    NOT_SAVED,
    (request: FakeRequest) => answer(request, 500, { message: "Internal Error" }),
  ],
  ["a proxy answered", NOT_SAVED, (request: FakeRequest) => answer(request, 502, "<html>")],
])("asks what became of the upload when %s, and keeps the file", async (_how, message, end) => {
  choose("table.ogg", "OggS\0sound");
  const request = await sending();
  end(request);
  await vi.waitFor(() => expect(alertText()).toBe(message));
  expect(asked).toEqual([`/campaigns/c1/ingest/uploads/${uploadName(request)}?kind=room`]);
  expect(fileKept()).toBe("table.ogg");
});

it("shows an upload that arrived though its answer was lost, without sending it again", async () => {
  choose("table.ogg", "OggS\0sound");
  const request = await sending();
  request.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(alertText()).toBe(INTERRUPTED));

  fate = async () => Response.json({ state: "pending" });
  submit();
  await vi.waitFor(() => expect(alertText()).toContain(PENDING));
  expect(FakeRequest.sent).toHaveLength(1);
});

it("sends an upload again under the same name, so that it becomes one session", async () => {
  choose("table.ogg", "OggS\0sound");
  const first = await sending();
  first.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(alertText()).toBe(INTERRUPTED));
  const again = await sending(2);
  expect(uploadName(again)).toMatch(/^[0-9a-f]{32}$/);
  expect(uploadName(again)).toBe(uploadName(first));
});

const EARLIER =
  "Your earlier try had already arrived, so Libby used the details you gave then, not the ones you gave this time.";
const setSpeaker = (id: string) => {
  const select = document.querySelector("select")!;
  select.value = id;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
};

it("keeps the name of an upload sent again with another speaker", async () => {
  openTracks();
  choose("1.ogg", "OggS\0sound");
  const first = await sending();
  first.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(alertText()).toBe(INTERRUPTED));
  setSpeaker("u2");
  const again = await sending(2);
  expect((again.body as FormData).get("userId")).toBe("u2");
  expect(uploadName(again)).toBe(uploadName(first));
});

const WRONG = "If those details were wrong, delete the session and upload it again.";
const ASK = "If those details were wrong, ask the DM to delete the session, then upload it again.";
const SAVED = { state: "saved", url: "/campaigns/c1/sessions/s1" };
it.each([
  [SAVED, true, `${EARLIER} ${WRONG} Open the session`],
  // Players can't delete a session.
  [SAVED, false, `${EARLIER} ${ASK} Open the session`],
  [{ state: "pending" }, true, `${PENDING} ${EARLIER} Back to The Drowned Index`],
])("says that an earlier try arrived with other details (%j, %s)", async (state, may, text) => {
  await reopen(may);
  openTracks();
  choose("1.ogg", "OggS\0sound");
  (await sending()).dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(alertText()).toBe(INTERRUPTED));
  setSpeaker("u2");
  fate = async () => Response.json(state);
  submit();
  await vi.waitFor(() => expect(alertText()).toBe(text));
  expect(FakeRequest.sent).toHaveLength(1);
  // It is settled, so the same files are a new upload from now on.
  expect(localStorage).toHaveLength(0);
  fate = async () => Response.json({ state: "none" });
  await reopen();
  openTracks();
  choose("1.ogg", "OggS\0sound");
  setSpeaker("u2");
  const again = await sending(2);
  expect(uploadName(again)).not.toBe(uploadName(FakeRequest.sent[0]!));
});

it("sends other details as a new upload where the name of a deleted one is remembered", async () => {
  openTracks();
  choose("1.ogg", "OggS\0sound");
  const first = await sending();
  first.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(alertText()).toBe(INTERRUPTED));
  fate = async () => Response.json({ state: "deleted" });
  setSpeaker("u2");
  const again = await sending(2);
  expect(uploadName(again)).not.toBe(uploadName(first));
  // The new name is the one remembered now.
  expect(Object.values({ ...localStorage }).join()).toContain(uploadName(again)!);
});

it("sends other details only once it is known what became of the first try", async () => {
  openTracks();
  choose("1.ogg", "OggS\0sound");
  (await sending()).dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(alertText()).toBe(INTERRUPTED));
  setSpeaker("u2");
  fate = async () => Response.json({ message: "Unknown" }, { status: 503 });
  submit();
  await vi.waitFor(() => expect(alertText()).toContain("Libby can't tell you yet"));
  expect(FakeRequest.sent).toHaveLength(1);
  fate = async () => Response.json({ state: "none" });
  await sending(2);
});

it("forgets the name once the session is there", async () => {
  const went = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
  choose("table.ogg", "OggS\0sound");
  const request = await sending();
  expect(localStorage).toHaveLength(1);
  answer(request, 200, { sessionId: "s1", url: "/campaigns/c1/sessions/s1" });
  await vi.waitFor(() => expect(went).toHaveBeenCalledWith("/campaigns/c1/sessions/s1"));
  expect(localStorage).toHaveLength(0);
  went.mockRestore();
});

it("sends an upload whose session was deleted as a new one", async () => {
  choose("table.ogg", "OggS\0sound");
  const first = await sending();
  first.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(alertText()).toBe(INTERRUPTED));
  fate = async () => Response.json({ state: "deleted" });
  expect(uploadName(await sending(2))).not.toBe(uploadName(first));
});

it.each([
  [true, "Try again in a moment. She won't add the session twice."],
  [false, "Keep this page open and try again in a moment. She won't add the session twice."],
])(
  "doesn't claim to know what it can't find out (browser keeps things: %s)",
  async (keeps, end) => {
    if (!keeps) {
      vi.stubGlobal("localStorage", {
        getItem: () => null,
        setItem() {
          throw new Error("full");
        },
        removeItem() {},
      });
    }
    choose("table.ogg", "OggS\0sound");
    const request = await sending();
    vi.useFakeTimers();
    try {
      fate = () => Promise.reject(new TypeError("Failed to fetch"));
      request.dispatchEvent(new Event("error"));
      await vi.advanceTimersByTimeAsync(61_000);
      flushSync();
    } finally {
      vi.useRealTimers();
    }
    expect(alertText()).toBe(
      `The connection was lost, so Libby can't tell you yet whether the upload arrived. ${end}`,
    );
    expect(asked.length).toBeGreaterThan(10);
    expect(fileKept()).toBe("table.ogg");
  },
);

it("sends nothing while the server fails, which would take no upload either", async () => {
  choose("table.ogg", "OggS\0sound");
  answerSpeakers = async () => Response.json({ message: "Internal Error" }, { status: 500 });
  submit();
  await vi.waitFor(() => expect(alertText()).toBe(NOT_SAVED));
  expect(FakeRequest.sent).toHaveLength(0);
  expect(fileKept()).toBe("table.ogg");
});

it("doesn't say that nothing was added when an earlier try may have been", async () => {
  choose("table.ogg", "OggS\0sound");
  const first = await sending();
  first.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(alertText()).toBe(INTERRUPTED));
  fate = async () => Response.json({ message: "Unknown" }, { status: 503 });
  answer(await sending(2), 503, { message: NOT_SAVED });
  await vi.waitFor(() => expect(alertText()).toContain("Libby can't tell you yet"));
});
