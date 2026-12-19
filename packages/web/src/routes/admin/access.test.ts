import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  ADMIN,
  CAMPAIGN,
  DM,
  OUTSIDER,
  PLAYER,
  resetAccess,
  resetAccessQueries,
} from "../../test/campaign-access.ts";
import { formRequest, outcome, routeEvent, type Outcome } from "../../test/route.ts";

// Site administration is for site admins alone. Running a campaign, as its DM,
// grants nothing here.

const PROVIDER = "44444444-4444-4444-8444-444444444444";

vi.mock("$lib/server/env", () => ({ ADMIN_DISCORD_IDS: new Set<string>() }));

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../test/campaign-access.ts");
  const provider = {
    id: "44444444-4444-4444-8444-444444444444",
    name: "Home GPU",
    kind: "openai-compatible",
    baseUrl: "http://gpu.local/v1",
    apiKey: null,
    discoveredModels: [],
    enabledModels: [],
  };
  return {
    ...actual,
    ...accessQueries,
    listUsersForAdmin: vi.fn(async () => []),
    listAdminRoleChanges: vi.fn(async () => []),
    revokeAdmin: vi.fn(async () => "revoked"),
    listRecentDmGrants: vi.fn(async () => []),
    grantDmCredit: vi.fn(async () => ({
      applied: true,
      creditUntil: new Date("2027-01-01T00:00:00Z"),
      billingSubscriptionId: null,
      subscriptionStatus: "none",
    })),
    revokeDmCredit: vi.fn(async () => ({
      applied: true,
      creditUntil: null,
      billingSubscriptionId: null,
      subscriptionStatus: "none",
    })),
    setDmFreeAccess: vi.fn(async () => true),
    listAiProviders: vi.fn(async () => [provider]),
    listAiAssignments: vi.fn(async () => []),
    listAiOutages: vi.fn(async () => []),
    listAiSettingsWaits: vi.fn(async () => []),
    listCampaigns: vi.fn(async () => []),
    getAiProvider: vi.fn(async () => provider),
    getAiProviderConnection: vi.fn(async () => provider),
    recordAiProviderCheck: vi.fn(async () => {}),
    setAiAssignments: vi.fn(async () => {}),
    createAiProvider: vi.fn(async () => provider.id),
    updateAiProvider: vi.fn(async () => true),
    deleteAiProvider: vi.fn(async () => "deleted"),
  };
});

// Billing is off here; the admin actions still write grants.
vi.mock("$lib/server/billing", () => ({ billing: null }));

vi.mock("@rainbot/worker/ai", () => ({
  // Never reaches a provider.
  listProviderModels: vi.fn(async () => ["model-a"]),
}));

const db = await import("@rainbot/db");
const { listProviderModels } = await import("@rainbot/worker/ai");
const users = await import("./+page.server.ts");
const ai = await import("./ai/+page.server.ts");
const provider = await import("./ai/providers/[id]/+page.server.ts");
const campaignAi = await import("./ai/campaigns/[campaignId]/+page.server.ts");

type Handler = (event: never) => unknown;

function call(handler: Handler, user: string | null, request?: () => Request): Promise<Outcome> {
  return outcome(() =>
    handler(
      routeEvent(handler, {
        user,
        url: "http://localhost/admin",
        params: { id: PROVIDER, campaignId: CAMPAIGN },
        request: request?.(),
      }) as never,
    ),
  );
}

const providerForm = () =>
  formRequest({ name: "Home GPU", kind: "openai-compatible", baseUrl: "http://gpu.local/v1" });

interface Gate {
  name: string;
  handler: Handler;
  page?: boolean;
  request?: () => Request;
  writes?: () => Mock[];
}

const gates: Gate[] = [
  { name: "users page", handler: users.load, page: true },
  {
    name: "users: give months of credit",
    handler: users.actions.credit,
    request: () => formRequest({ userId: PLAYER, months: "3" }),
    writes: () => [vi.mocked(db.grantDmCredit)],
  },
  {
    name: "users: take back credit",
    handler: users.actions.revokeCredit,
    request: () => formRequest({ userId: PLAYER }),
    writes: () => [vi.mocked(db.revokeDmCredit)],
  },
  {
    name: "users: give free access",
    handler: users.actions.freeAccess,
    request: () => formRequest({ userId: PLAYER, on: "true" }),
    writes: () => [vi.mocked(db.setDmFreeAccess)],
  },
  {
    name: "users: remove admin",
    handler: users.actions.revokeAdmin,
    request: () => formRequest({ userId: ADMIN }),
    writes: () => [vi.mocked(db.revokeAdmin)],
  },
  {
    name: "AI page",
    handler: ai.load,
    page: true,
    // Outages and held sessions are read only once the visitor is an admin.
    writes: () => [vi.mocked(db.listAiOutages), vi.mocked(db.listAiSettingsWaits)],
  },
  {
    name: "AI: test a provider",
    handler: ai.actions.test,
    request: () => formRequest({ providerId: PROVIDER }),
    writes: () => [vi.mocked(db.recordAiProviderCheck), vi.mocked(listProviderModels)],
  },
  {
    name: "AI: save defaults",
    handler: ai.actions.defaults,
    request: () => formRequest({}),
    writes: () => [vi.mocked(db.setAiAssignments)],
  },
  {
    name: "AI: pick a campaign to override",
    handler: ai.actions.override,
    request: () => formRequest({ campaignId: CAMPAIGN }),
  },
  { name: "provider page", handler: provider.load, page: true },
  {
    name: "provider: test",
    handler: provider.actions.test,
    request: providerForm,
    writes: () => [vi.mocked(listProviderModels), vi.mocked(db.recordAiProviderCheck)],
  },
  {
    name: "provider: save",
    handler: provider.actions.save,
    request: providerForm,
    writes: () => [vi.mocked(db.updateAiProvider), vi.mocked(db.createAiProvider)],
  },
  {
    name: "provider: delete",
    handler: provider.actions.delete,
    writes: () => [vi.mocked(db.deleteAiProvider)],
  },
  { name: "campaign AI page", handler: campaignAi.load, page: true },
  {
    name: "campaign AI: save",
    handler: campaignAi.actions.save,
    request: () => formRequest({}),
    writes: () => [vi.mocked(db.setAiAssignments)],
  },
  {
    name: "campaign AI: remove overrides",
    handler: campaignAi.actions.remove,
    writes: () => [vi.mocked(db.setAiAssignments)],
  },
];

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.clearAllMocks();
});

describe.each(gates)("$name", (gate) => {
  const run = (user: string | null) => call(gate.handler, user, gate.request);

  it("is open to a site admin", async () => {
    const result = await run(ADMIN);
    expect(result).not.toMatchObject({ kind: "error" });
    if (result.kind === "redirect") expect(result.location).not.toMatch(/^\/auth\//);
  });

  // The DM runs a campaign but is not a site admin.
  it.each([DM, PLAYER, OUTSIDER])("refuses %s", async (user) => {
    const result = await run(user);
    expect(result).toMatchObject({ kind: "error", status: 403 });
    for (const write of gate.writes?.() ?? []) expect(write).not.toHaveBeenCalled();
  });

  it("refuses someone signed out", async () => {
    const result = await run(null);
    if (gate.page) {
      expect(result).toMatchObject({ kind: "redirect", status: 303 });
      expect((result as { location: string }).location).toBe("/auth/login?returnTo=%2Fadmin");
    } else {
      expect(result).toMatchObject({ kind: "error", status: 401 });
    }
    for (const write of gate.writes?.() ?? []) expect(write).not.toHaveBeenCalled();
  });

  it("refuses a former admin once the flag is removed", async () => {
    const { access } = await import("../../test/campaign-access.ts");
    access.admins.delete(ADMIN);
    expect(await run(ADMIN)).toMatchObject({ kind: "error", status: 403 });
  });
});
