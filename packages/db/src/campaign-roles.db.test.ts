import { expect, it } from "vitest";
import { addCampaignMember, createCampaign } from "./campaigns.ts";
import { db } from "./client.ts";
import { getCampaignAccess, getCampaignRoleHolders } from "./queries.ts";
import { users } from "./schema.ts";

const campaign = (dm: string) =>
  createCampaign({ name: "The Mirrorways", dm: { id: dm, username: dm } });

// A recording goes by getCampaignRoleHolders while the database is down, so it
// must name exactly the people getCampaignAccess lets in.
it("names the people getCampaignAccess knows as members and admins", async () => {
  const { id } = await campaign("dm");
  const other = await campaign("other-dm");
  await addCampaignMember({
    campaignId: id,
    user: { id: "player", username: "player" },
    characterName: "Ireena",
  });
  await addCampaignMember({
    campaignId: other.id,
    user: { id: "other-player", username: "other-player" },
    characterName: "Strahd",
  });
  await db.insert(users).values({ id: "admin", username: "admin", isAdmin: true });

  const { memberIds, adminIds } = await getCampaignRoleHolders(id);

  expect(memberIds.toSorted()).toEqual(["dm", "player"]);
  expect(adminIds).toEqual(["admin"]);
  for (const user of ["dm", "player", "other-dm", "other-player", "admin", "stranger"]) {
    expect(await getCampaignAccess(id, user)).toMatchObject({
      isMember: memberIds.includes(user),
      isAdmin: adminIds.includes(user),
    });
  }
});
