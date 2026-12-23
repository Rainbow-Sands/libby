import { beforeEach, expect, it, vi } from "vitest";

// What Ask Libby reads of a session once a voice is left out in Who's who.
const state = vi.hoisted(() => ({ notesWithheld: false, leftOut: [] as string[] }));
const SESSION = { id: "s1", number: 1, title: "Tea", startedAt: new Date("2026-12-01T20:00:00Z") };
const refs = () => ({
  transcriptArtifact: { id: "t" },
  ledgerArtifact: { id: "l" },
  detailedRecordArtifact: null,
  notesWithheld: state.notesWithheld,
});

vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  getCampaignName: async () => "The Mirrorways",
  getCampaignTable: async () => [],
  listWorldSessions: async () => [SESSION],
  listWorldCorrections: async () => [],
  listSpellingFixes: async () => [],
  getWorldSummary: async () => [],
  resolveAiModel: async () => ({}),
  getSessionDetail: async () => ({
    campaignId: "c1",
    recap: "Mae took the key.",
    recapSections: {
      sections: {
        recap: "Mae took the key.",
        leftOff: "",
        openThreads: [],
        loot: [],
        epicMoments: [],
        newFaces: [],
        rulings: [],
      },
    },
    ...refs(),
  }),
  getSessionArtifactRefs: async () => new Map([["s1", refs()]]),
  getLeftOutClips: async () => new Map([["s1", new Set(state.leftOut)]]),
}));
const segment = (segmentId: string, second: number, text: string) => ({
  segmentId,
  timestamp: `2026-12-01T20:00:0${second}.000Z`,
  userId: "guest:x",
  username: "x",
  text,
  noSpeechProb: 0,
  whisper: null,
});
vi.mock("@rainbot/storage", () => ({
  loadSessionLedgerArtifact: async () => ({
    events: [],
    entities: [],
    loot: [],
    threads: [],
    quotes: [],
    rulings: [],
    uncertainties: [],
    leftOff: "Mae took the key.",
  }),
  loadDetailedRecordArtifact: async () => null,
  loadTranscriptArtifact: async () => ({
    version: 1,
    segments: [segment("mae", 0, "I take the key."), segment("gm", 5, "The door opens.")],
  }),
}));
vi.mock("../ai/index.ts", () => ({ languageModel: () => ({}) }));

const { loadCampaignChat } = await import("./load.ts");
const { campaignReadTools } = await import("./campaign-chat.ts");

async function read() {
  const loaded = await loadCampaignChat({
    campaignId: "c1",
    context: { kind: "campaign" } as never,
    surface: "web",
    canAccess: Promise.resolve(true),
  });
  if (!loaded.ok) throw new Error(loaded.reason);
  const { chat } = loaded;
  const material = (await chat.loadSession("s1"))!;
  const searched = (await chat.loadSearchMaterial(["s1"])).get("s1")!;
  const tools = campaignReadTools({ campaignId: "c1", ...chat });
  const options = { toolCallId: "1", messages: [] } as never;
  const window = await tools.readTranscriptWindow.execute!(
    { session: "1", from: "0:00:00" },
    options,
  );
  const found = await tools.searchCampaign.execute!({ query: "key" }, options);
  const session = await tools.readSession.execute!({ session: "1" }, options);
  return { material, searched, window, found: String(found), session: String(session) };
}

beforeEach(() => {
  state.notesWithheld = false;
  state.leftOut = [];
});

it("reads recap, notes and transcript of a session as it is", async () => {
  const { material, searched, window, session } = await read();
  expect(material).toMatchObject({ recap: "Mae took the key.", ledger: expect.anything() });
  expect(searched.ledger).not.toBeNull();
  expect(window).toContain("I take the key.");
  expect(session).toContain("Mae took the key.");
});

it("reads nothing a voice left out said, and says why the notes are missing", async () => {
  state.notesWithheld = true;
  state.leftOut = ["mae"];
  const { material, searched, window, found, session } = await read();
  expect(material).toMatchObject({ recap: null, recapSections: null, ledger: null });
  expect(searched.ledger).toBeNull();
  // The line kept has the time it had, as citations count.
  expect(window).toContain("[0:00:05] x: The door opens.");
  expect(`${window}${found}${session}`).not.toMatch(/take the key|took the key/);
  expect(session).toContain("may hold what a voice said that is left out");
});
