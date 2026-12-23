import { error, redirect } from "@sveltejs/kit";
import {
  DORMANT_AFTER_SESSIONS,
  getCampaignAccess,
  getCampaignDetail,
  getWorldProgress,
  getWorldSummary,
  lastMentioned,
  listWorldSessions,
  pageNames,
  summaryLine,
} from "@rainbot/db";
import { loginHref } from "$lib/login";
import { billing } from "$lib/server/billing";
import { emptyWorldNote, worldBillingLink, worldHoldNote } from "$lib/server/world-empty";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ params, locals, url }) => {
  if (!locals.user) throw redirect(303, loginHref(url));

  const [access, campaign, world, worldSessions, mentioned, billedProgress] = await Promise.all([
    getCampaignAccess(params.id, locals.user.id),
    getCampaignDetail(params.id),
    getWorldSummary(params.id),
    listWorldSessions(params.id),
    lastMentioned(params.id),
    // Only billing holds up a world that has pages and is said so here.
    billing ? getWorldProgress(params.id) : null,
  ]);
  if (!access.canAccess) throw error(403, "You cannot view this campaign.");
  if (!campaign) throw error(404, "Campaign not found.");
  const numbers = new Map(worldSessions.map((session) => [session.id, session.number]));
  const mentionedIn = (pageId: string) => numbers.get(mentioned.get(pageId) ?? "") ?? null;
  const latest = Math.max(
    0,
    ...world.map((page) =>
      Math.max(numbers.get(page.revisionSessionId) ?? 0, mentionedIn(page.id) ?? 0),
    ),
  );

  // An empty world says why, from where its chain stands; without billing
  // that extra round trip only happens then, since it's rare and small.
  const progress =
    billedProgress ?? (world.length === 0 ? await getWorldProgress(campaign.id) : null);
  const billingLink =
    progress &&
    (await worldBillingLink(progress, campaign.id, {
      userId: locals.user.id,
      isMember: access.isMember,
    }));
  const empty =
    progress && world.length === 0
      ? emptyWorldNote({ progress, numbers, isAdmin: access.isAdmin, billingLink })
      : null;
  const hold =
    progress && world.length > 0 ? worldHoldNote({ progress, numbers, billingLink }) : null;

  return {
    empty,
    hold,
    campaign: { id: campaign.id, name: campaign.name },
    latestSession: latest || null,
    dormantAfter: DORMANT_AFTER_SESSIONS,
    pages: world.map((page) => ({
      slug: page.slug,
      kind: page.kind,
      name: page.content.name,
      // Searched, never linked, so references count too.
      names: [...pageNames(page.content), ...page.content.references],
      line: summaryLine(page.content.summary),
      status: page.content.status,
      avatarId: page.avatarId,
      created: page.createdInSessionId === page.revisionSessionId,
      changedIn: numbers.get(page.revisionSessionId) ?? null,
      // The newest session whose recap mentions it, for telling dormant quests.
      mentionedIn: mentionedIn(page.id),
    })),
  };
};
