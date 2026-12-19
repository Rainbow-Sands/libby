// Who may manage a campaign: its details, members, invite link, schedule and
// reminders. The one rule both the web app and the Discord bot check, so the
// two can't disagree. It reads only Libby's own roles: the campaign's DM and
// the site admin flag (users.is_admin). Discord server permissions play no
// part, since a campaign's DM need not be a server admin.
export function canManageCampaign(
  campaign: { dmId: string | null },
  user: { id: string; isAdmin: boolean },
): boolean {
  return user.isAdmin || (campaign.dmId !== null && campaign.dmId === user.id);
}
