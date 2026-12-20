// What Ask Libby reads about a fixture's campaign, built from the fixture and
// a saved run's outputs instead of the database: two sessions (the previous
// one, with only its recap, which search reads as its detailed record, and
// the fixture's session, with its transcript and the run's ledger, recap and
// title), the world after the run's world update, and the cast. The chat's own prompt assembly and read tools run over it;
// only readPage, which reads page history from the database, is replaced.

import {
  characterCast,
  renderRecapMarkdown,
  type RecapSections,
  type WorldPageState,
  type WorldSession,
} from "@rainbot/db";
import { tool } from "ai";
import { z } from "zod";
import {
  buildCampaignSystem,
  buildViewSystem,
  campaignReadTools,
  formatPageContent,
  type ChatTimes,
  type SearchMaterial,
  type SessionViewMaterial,
} from "../chat/campaign-chat.ts";
import {
  fixtureTable,
  fixtureWorld,
  PREVIOUS_SESSION_ID,
  SESSION_ID,
  type Fixture,
} from "./fixtures.ts";
import { pageSummary, worldStatesAfterSession, type FixtureRun } from "./harness.ts";

export const ASK_CAMPAIGN_NAME = "Eval campaign";
// The web pane's times, in a fixed zone so prompts are the same everywhere.
export const ASK_TIMES: ChatTimes = { timeZone: "UTC" };

export interface AskMaterial {
  sessions: WorldSession[];
  world: WorldPageState[];
  system: ReturnType<typeof buildCampaignSystem>[];
  tools: ReturnType<typeof askTools>;
}

function sessionsOf(fixture: Fixture, run: FixtureRun): WorldSession[] {
  const current: WorldSession = {
    id: SESSION_ID,
    title: run.title,
    startedAt: new Date(fixture.sessionStart),
    number: fixture.previous ? 2 : 1,
  };
  return fixture.previous
    ? [
        {
          id: PREVIOUS_SESSION_ID,
          title: fixture.previous.title,
          startedAt: new Date(fixture.previous.startedAt),
          number: 1,
        },
        current,
      ]
    : [current];
}

// The session a question is about, as loadSession would read it.
function sessionMaterial(
  fixture: Fixture,
  run: FixtureRun,
  session: WorldSession,
): SessionViewMaterial | null {
  if (session.id === SESSION_ID) {
    return {
      session,
      recap: run.recapMarkdown,
      recapSections: run.recap,
      ledger: run.ledger,
      detailedRecord: null,
      transcript: fixture.transcript,
    };
  }
  if (session.id === PREVIOUS_SESSION_ID && fixture.previous) {
    // Only its recap is known; its ledger and transcript are not fixtures.
    const sections: RecapSections = fixture.previous.recapSections;
    return {
      session,
      recap: renderRecapMarkdown(sections),
      recapSections: sections,
      ledger: null,
      detailedRecord: null,
      transcript: null,
    };
  }
  return null;
}

function askTools(
  fixture: Fixture,
  run: FixtureRun,
  sessions: WorldSession[],
  world: { pages: WorldPageState[]; touched: Set<string> },
) {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const load = async (id: string) => {
    const session = byId.get(id);
    return session ? sessionMaterial(fixture, run, session) : null;
  };
  const read = campaignReadTools({
    campaignId: "eval",
    sessions,
    times: ASK_TIMES,
    cast: characterCast(fixtureTable(fixture)),
    loadSession: load,
    // A session with no ledger is searched through its detailed record, as
    // load.ts reads one processed before ledgers. The previous session's
    // recap stands in for it, so a search can reach that session too.
    loadSearchMaterial: async (ids) => {
      const found = new Map<string, SearchMaterial>();
      for (const id of ids) {
        const material = await load(id);
        if (!material) continue;
        found.set(id, {
          ledger: material.ledger,
          detailedRecord: material.ledger ? null : material.recap,
          transcript: material.transcript,
        });
      }
      return found;
    },
  });
  return {
    ...read,
    // readPage as campaignReadTools writes it, from the eval's world: pages
    // that existed before the session changed in session 1, and those the
    // update touched in this one.
    readPage: tool({
      description: read.readPage.description,
      inputSchema: z.object({ page: z.string().describe("The page's slug or exact name") }),
      execute: async ({ page }) => {
        const wanted = page.trim().toLocaleLowerCase();
        const found = world.pages.find(
          (candidate) =>
            candidate.slug === page || candidate.content.name.toLocaleLowerCase() === wanted,
        );
        if (!found) return `No page is called "${page}".`;
        const changes = [
          ...(fixture.world.some((before) => before.slug === found.slug) && fixture.previous
            ? [PREVIOUS_SESSION_ID]
            : []),
          ...(world.touched.has(found.slug) ? [SESSION_ID] : []),
        ].map((id) => `session ${byId.get(id)!.number}`);
        return [
          formatPageContent(found.slug, found.kind, found.content, byId),
          "",
          `Changed in: ${changes.join(", ")}`,
        ].join("\n");
      },
    }),
    // The web pane's proposeChanges, which no question asks for. A call is
    // answered without proposing anything, and shows in the answer's steps.
    proposeChanges: tool({
      description:
        "Propose changes to the world wiki. Nothing is written: the person sees every affected page and applies or cancels the proposal.",
      inputSchema: z.object({}).passthrough(),
      execute: async () =>
        "Problems, nothing was shown: proposals can't be made in this conversation.",
    }),
  };
}

// The chat's system prompt and tools for a fixture, as the web pane builds
// them for someone on the campaign's home page. The run must have a ledger,
// recap, title and world update.
export function askMaterial(fixture: Fixture, run: FixtureRun): AskMaterial {
  if (!run.ledger || !run.recap || !run.worldUpdate) {
    throw new Error(`${fixture.id}: the run has no ledger, recap or world update to ask about`);
  }
  const sessions = sessionsOf(fixture, run);
  const after = worldStatesAfterSession(fixtureWorld(fixture), run.worldUpdate, run.recap);
  const table = fixtureTable(fixture);
  return {
    sessions,
    world: after.pages,
    system: [
      buildCampaignSystem(
        {
          campaignName: ASK_CAMPAIGN_NAME,
          table,
          sessions,
          world: after.pages.map((page) => pageSummary(page, after)),
          corrections: fixture.corrections,
          times: ASK_TIMES,
        },
        "web",
      ),
      buildViewSystem("The person is on the campaign's home page.", null),
    ],
    tools: askTools(fixture, run, sessions, after),
  };
}
