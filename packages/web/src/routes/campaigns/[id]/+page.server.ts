import { error, redirect } from "@sveltejs/kit";
import {
  getFailedSessionClips,
  getCampaignAccess,
  getCampaignDetail,
  getClipFailures,
  getLatestRunErrors,
  getWorldProgress,
  getCampaignDmState,
  getWorldSummary,
  listSilentRecordings,
  listWorldSessions,
  nameKey,
  type WorldPageKind,
} from "@rainbot/db";
import { loginHref } from "$lib/login";
import { getBotInviteUrl } from "$lib/server/discord";
import {
  describeSessionFailure,
  failureNeedsClips,
  type SessionFailureContext,
} from "$lib/server/session-failure";
import { emptyWorldNote, worldBillingLink } from "$lib/server/world-empty";
import { hasRecordedSession } from "$lib/sessions";
import { silentRecordingsSummary } from "$lib/silent-recordings";
import { campaignStanding } from "$lib/server/campaign-standing";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ params, locals, url }) => {
  if (!locals.user) throw redirect(303, loginHref(url));

  const [access, campaign, world, silent, dmState] = await Promise.all([
    getCampaignAccess(params.id, locals.user.id),
    getCampaignDetail(params.id),
    getWorldSummary(params.id),
    listSilentRecordings(params.id),
    // Only for the banner about recaps: failing to read billing must not hide
    // the campaign, or the way to upload a session.
    getCampaignDmState(params.id).catch((cause: unknown) => {
      console.error(`Could not read billing for campaign ${params.id}:`, cause);
      return null;
    }),
  ]);
  if (!access.canAccess) throw error(403, "You cannot view this campaign.");
  if (!campaign) throw error(404, "Campaign not found.");

  // Why each failed session failed, in one short line for the session list.
  const failedIds = campaign.sessions
    .filter((session) => session.status === "failed")
    .map((session) => session.id);
  const runErrors = await getLatestRunErrors(failedIds);
  const failures: Record<string, string> = Object.fromEntries(
    await Promise.all(
      failedIds.map(async (id) => {
        const runError = runErrors.get(id) ?? null;
        const context = failureNeedsClips(runError) ? await failureContext(id) : undefined;
        return [id, describeSessionFailure(runError, context).summary] as const;
      }),
    ),
  );

  const counts: Partial<Record<WorldPageKind, number>> = {};
  for (const page of world) counts[page.kind] = (counts[page.kind] ?? 0) + 1;
  const openQuests = world.filter(
    (page) => page.kind === "quest" && page.content.status !== "resolved",
  ).length;

  // A player's character page: the one tied to them, or one with their
  // character's name.
  const characters = world.filter((page) => page.kind === "character");
  const characterPages = Object.fromEntries(
    campaign.members.flatMap((member) => {
      const page =
        characters.find((candidate) => candidate.memberUserId === member.id) ??
        (member.characterName
          ? characters.find(
              (candidate) => nameKey(candidate.content.name) === nameKey(member.characterName!),
            )
          : undefined);
      return page ? [[member.id, { slug: page.slug, avatarId: page.avatarId }]] : [];
    }),
  );

  // Matches requireCampaignManager: the DM or an application admin.
  const canManage =
    access.isAdmin ||
    campaign.members.some((member) => member.role === "dm" && member.id === locals.user?.id);

  const recorded = hasRecordedSession(campaign.sessions);

  const viewer = { userId: locals.user.id, isMember: access.isMember };
  const standing = dmState && campaignStanding(dmState, viewer);

  // An empty world says why, as the world index does (emptyWorldNote).
  const empty =
    world.length === 0
      ? await (async () => {
          const [progress, worldSessions] = await Promise.all([
            getWorldProgress(campaign.id),
            listWorldSessions(campaign.id),
          ]);
          return emptyWorldNote({
            progress,
            numbers: new Map(worldSessions.map((session) => [session.id, session.number])),
            isAdmin: access.isAdmin,
            billingLink: await worldBillingLink(progress, campaign.id, viewer, standing),
          });
        })()
      : null;

  return {
    campaign,
    failures,
    // The per-player uploads with files in which Libby couldn't hear anyone.
    silentRecordings: Object.fromEntries(
      [...silent].map(([id, recordings]) => [id, silentRecordingsSummary(recordings)]),
    ),
    canIngest: access.isMember,
    standing,
    canManage,
    // The DM's get-started steps, until the campaign is linked and recorded.
    botInviteUrl: canManage && (!campaign.linked || !recorded) ? getBotInviteUrl() : null,
    recorded,
    world: { total: world.length, counts, openQuests, empty },
    characterPages,
  };
};

async function failureContext(sessionId: string): Promise<SessionFailureContext> {
  const [failures, clips] = await Promise.all([
    getClipFailures(sessionId),
    getFailedSessionClips(sessionId),
  ]);
  return { ...failures, clips };
}
