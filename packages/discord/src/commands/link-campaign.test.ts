import { MessageFlags } from "discord.js";
import type { CampaignCreation, CampaignRefusal } from "@rainbot/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What /link-campaign tells someone with nothing to link, in the reply and in
// the picker: what the web app would let them do. Who may create a campaign is
// @rainbot/db's rule, tested in billing.db.test.ts.

const audioLimitModule = await vi.hoisted(async () => {
  const { parseAudioKeepDays, keepDaysText } = await import("../../../db/src/audio-limit.ts");
  return { audioLimit: () => parseAudioKeepDays(process.env.AUDIO_KEEP_DAYS), keepDaysText };
});
const db = vi.hoisted(() => ({
  getCampaignCreation: vi.fn(),
  getUnlinkedCampaignsForDm: vi.fn(),
  linkCampaignToGuild: vi.fn(),
  ...audioLimitModule,
}));
const env = vi.hoisted(() => ({
  WEB_URL: "https://libby.example/",
  ADMIN_DISCORD_IDS: new Set(["owner-1"]),
}));
vi.mock("@rainbot/db", () => db);
vi.mock("../env.ts", () => env);

const { linkCampaign } = await import("./link-campaign.ts");
const { NO_CAMPAIGN_VALUE } = await import("./autocomplete.ts");

const REPLY = "Only a campaign's DM can link it, and you have no campaigns waiting to be linked. ";
const HINT = "No campaigns waiting to be linked — ";
const CREATE =
  "To run your own, create one at <https://libby.example/campaigns/new>, then run this again.";
const KEEPS = `${CREATE} Libby will record every session and keep it safe.`;
const SUBSCRIBE =
  "so the recaps will wait. Subscribe at <https://libby.example/run-a-game> and she'll write them up.";
const RENEW = `${KEEPS} Your Libby subscription has ended, so the recaps will wait. Renew at <https://libby.example/account> and she'll write them up.`;
const CREATE_HINT = "create one in the Libby web app";
const FEW = "Libby is only taking on a few Dungeon Masters for now";

function creation(
  billingEnabled: boolean,
  hasDmAccess: boolean,
  limit = 0,
  used = 0,
  reason: CampaignRefusal["reason"] = limit > 0 ? "trial_used" : "not_subscribed",
  action: CampaignRefusal["action"] = reason === "subscription_ended" ? "renew" : "subscribe",
): CampaignCreation {
  const remaining = Math.max(0, limit - used);
  const active = hasDmAccess || remaining > 0;
  return {
    allowed: billingEnabled || active,
    refusal: active ? null : { reason, action },
    hasDmAccess,
    billingEnabled,
    trial: { limit, used, remaining },
  };
}

async function reply() {
  const interaction = {
    guildId: "guild-1",
    guild: { name: "The Table" },
    user: { id: "user-1" },
    options: { getString: () => NO_CAMPAIGN_VALUE },
    reply: vi.fn(async (_payload: { content: string; flags: number }) => {}),
  };
  await linkCampaign.handler(interaction as never);
  expect(interaction.reply).toHaveBeenCalledOnce();
  return interaction.reply.mock.calls[0]![0];
}

async function picker(typed = "") {
  const interaction = {
    guildId: "guild-1",
    user: { id: "user-1" },
    options: { getFocused: () => typed },
    respond: vi.fn(async (_choices: { name: string; value: string }[]) => {}),
  };
  await linkCampaign.autocomplete(interaction as never);
  expect(interaction.respond).toHaveBeenCalledOnce();
  return interaction.respond.mock.calls[0]![0];
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("WEB_URL", env.WEB_URL);
  db.getUnlinkedCampaignsForDm.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/link-campaign with a limit on audio", () => {
  it.each([
    ["30", "30 days"],
    ["1", "1 day"],
  ])("promises the audio for no longer than AUDIO_KEEP_DAYS=%s", async (days, kept) => {
    vi.stubEnv("AUDIO_KEEP_DAYS", days);
    db.getCampaignCreation.mockResolvedValue(creation(true, false, 3, 3));
    expect((await reply()).content).toContain(
      `${CREATE} Libby will record every session and keep the audio for ${kept}. You've used your 3 free sessions, so the recaps will wait. Subscribe at <https://libby.example/run-a-game> and she'll write up the ones she still has the audio of.`,
    );
  });
});

describe("/link-campaign with nothing to link", () => {
  it.each([
    ["billing off, no DM access", creation(false, false), `${FEW}.`, FEW],
    ["billing off, DM access", creation(false, true), CREATE, "create one in the Libby web app"],
    [
      "billing on, DM access and no trial",
      creation(true, true),
      CREATE,
      "create one in the Libby web app",
    ],
    [
      "billing on, DM access and an unused trial",
      creation(true, true, 3),
      CREATE,
      "create one in the Libby web app",
    ],
    [
      "billing on, unused trial",
      creation(true, false, 3),
      `${CREATE} Your first 3 sessions with Libby are free, no card needed.`,
      "create one in the Libby web app, 3 free sessions left",
    ],
    [
      "billing on, unused trial of one",
      creation(true, false, 1),
      `${CREATE} Your first session with Libby is free, no card needed.`,
      "create one in the Libby web app, 1 free session left",
    ],
    [
      "billing on, two trial sessions left",
      creation(true, false, 3, 1),
      `${CREATE} You have 2 free sessions left with Libby, no card needed.`,
      "create one in the Libby web app, 2 free sessions left",
    ],
    [
      "billing on, one trial session left",
      creation(true, false, 3, 2),
      `${CREATE} You have 1 free session left with Libby, no card needed.`,
      "create one in the Libby web app, 1 free session left",
    ],
    [
      "billing on, trial used up",
      creation(true, false, 3, 3),
      `${KEEPS} You've used your 3 free sessions, ${SUBSCRIBE}`,
      CREATE_HINT,
    ],
    [
      "billing on, trial of one used up",
      creation(true, false, 1, 1),
      `${KEEPS} You've used your 1 free session, ${SUBSCRIBE}`,
      CREATE_HINT,
    ],
    [
      "billing on, no trial",
      creation(true, false),
      `${KEEPS} You don't have a Libby subscription yet, ${SUBSCRIBE}`,
      CREATE_HINT,
    ],
    [
      "billing on, subscription ended after the trial's sessions",
      creation(true, false, 3, 10, "subscription_ended"),
      RENEW,
      CREATE_HINT,
    ],
    [
      "billing on, subscription ended and no trial",
      creation(true, false, 0, 10, "subscription_ended"),
      RENEW,
      CREATE_HINT,
    ],
    [
      "billing on, credit ran out",
      creation(true, false, 3, 10, "credit_ended"),
      `${KEEPS} Your Libby credit has run out, ${SUBSCRIBE}`,
      CREATE_HINT,
    ],
    [
      "billing on, credit ran out after a subscription ended",
      creation(true, false, 3, 10, "credit_ended", "renew"),
      `${KEEPS} Your Libby credit has run out, so the recaps will wait. Renew your subscription at <https://libby.example/account> and she'll write them up.`,
      CREATE_HINT,
    ],
    [
      "billing on, free access ended",
      creation(true, false, 3, 10, "free_access_ended"),
      `${KEEPS} Your free access has ended, ${SUBSCRIBE}`,
      CREATE_HINT,
    ],
    [
      "billing on, credit taken back",
      creation(true, false, 3, 10, "credit_revoked"),
      `${KEEPS} Your credit is no longer available, ${SUBSCRIBE}`,
      CREATE_HINT,
    ],
    [
      "billing on, no longer a site admin",
      creation(true, false, 3, 10, null),
      `${KEEPS} ${SUBSCRIBE.replace("so the", "The")}`,
      CREATE_HINT,
    ],
    [
      "billing off, subscription ended",
      creation(false, false, 0, 10, "subscription_ended"),
      `${FEW}.`,
      FEW,
    ],
  ])("%s", async (_case, state, words, hint) => {
    db.getCampaignCreation.mockResolvedValue(state);

    const sent = await reply();
    const choices = await picker();

    expect(sent).toEqual({ content: REPLY + words, flags: MessageFlags.Ephemeral });
    expect(choices).toEqual([{ name: HINT + hint, value: NO_CAMPAIGN_VALUE }]);
    // Discord rejects a longer choice name, and the picker then shows nothing.
    expect(choices[0]!.name.length).toBeLessThanOrEqual(100);
    // Nobody is sent to an admin, and only those let in are told to create one.
    expect(sent.content + choices[0]!.name).not.toMatch(/admin|whoever/i);
    expect(/create one/.test(sent.content)).toBe(state.allowed);
    expect(/create one/.test(choices[0]!.name)).toBe(state.allowed);
    expect(db.getCampaignCreation).toHaveBeenCalledWith("user-1", env.ADMIN_DISCORD_IDS);
    expect(db.linkCampaignToGuild).not.toHaveBeenCalled();
  });
});

describe("/link-campaign with a campaign to link", () => {
  beforeEach(() => {
    db.getUnlinkedCampaignsForDm.mockResolvedValue([{ id: "c-1", name: "Curse of Strahd" }]);
  });

  it("offers the campaign, and no advice when the typed text doesn't match", async () => {
    expect(await picker("strahd")).toEqual([{ name: "Curse of Strahd", value: "c-1" }]);
    expect(await picker("tomb")).toEqual([
      { name: "None of your unlinked campaigns match", value: NO_CAMPAIGN_VALUE },
    ]);
    expect(db.getCampaignCreation).not.toHaveBeenCalled();
  });

  it("asks for a pick from the list instead of a new campaign", async () => {
    expect((await reply()).content).toBe(
      "You can only link a campaign you run that isn't linked yet. Pick one from the list.",
    );
    expect(db.getCampaignCreation).not.toHaveBeenCalled();
  });
});
