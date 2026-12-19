import {
  canManageCampaign,
  getCampaignAccess,
  getCampaignMeta,
  type RecordingControl,
} from "@rainbot/db";

// Who may start and stop a campaign's recording. Libby decides from its own
// records only: the campaign's setting, the caller's campaign role and the
// site admin flag. Discord server permissions play no part. Whoever may manage
// the campaign (canManageCampaign: its DM or a site admin) may always record.
export interface RecordingControlFacts {
  control: RecordingControl;
  userId: string;
  dmId: string | null;
  isMember: boolean;
  isAdmin: boolean;
}

export function canControlRecording({
  control,
  userId,
  dmId,
  isMember,
  isAdmin,
}: RecordingControlFacts): boolean {
  if (canManageCampaign({ dmId }, { id: userId, isAdmin })) return true;
  return control === "members" && isMember;
}

export type RecordingAction = "start" | "stop";

export function recordingRefusal(
  campaignName: string,
  control: RecordingControl,
  action: RecordingAction,
): string {
  return control === "dm"
    ? `Libby only lets the DM of **${campaignName}** ${action} recording.`
    : `Libby only lets the DM and players of **${campaignName}** ${action} recording.`;
}

export type RecordingControlCheck =
  | { allowed: true; campaignName: string }
  | { allowed: false; reply: string };

// The one check behind /start, /stop and the notice's Stop recording button.
// The caller has already made sure the campaign belongs to this server.
export async function checkRecordingControl(
  userId: string,
  campaignId: string,
  action: RecordingAction,
): Promise<RecordingControlCheck> {
  const [meta, access] = await Promise.all([
    getCampaignMeta(campaignId),
    getCampaignAccess(campaignId, userId),
  ]);
  if (!meta) return { allowed: false, reply: "That campaign does not exist in this server." };
  const allowed = canControlRecording({
    control: meta.recordingControl,
    userId,
    dmId: meta.dmId,
    isMember: access.isMember,
    isAdmin: access.isAdmin,
  });
  return allowed
    ? { allowed: true, campaignName: meta.name }
    : { allowed: false, reply: recordingRefusal(meta.name, meta.recordingControl, action) };
}
