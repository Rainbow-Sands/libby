import {
  canManageCampaign,
  getCampaignMeta,
  getCampaignRoleHolders,
  type RecordingControl,
} from "@rainbot/db";
import { escapeMarkdown } from "discord.js";
import { within } from "../within.ts";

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

// What the check reads: the campaign's setting and everyone with a role that
// counts. The same record decides whether it was just read or is remembered,
// so the two can't disagree about the rule.
export interface RecordingControlRecord {
  campaignName: string;
  control: RecordingControl;
  dmId: string | null;
  memberIds: ReadonlySet<string>;
  adminIds: ReadonlySet<string>;
}

// Whoever wants to stop a recording waits this long for the database. After
// that the last answer decides, and this one still counts when it comes.
export const CONTROL_WAIT_MS = 3_000;
// Only a database that hangs takes this long. A slow one must get to answer.
export const CONTROL_READ_LIMIT_MS = 60_000;

// Null when the campaign no longer exists. Rejects when the database is down.
export async function loadRecordingControl(
  campaignId: string,
): Promise<RecordingControlRecord | null> {
  const [meta, holders] = await within(
    Promise.all([getCampaignMeta(campaignId), getCampaignRoleHolders(campaignId)]),
    CONTROL_READ_LIMIT_MS,
    "checking who may record",
  );
  if (!meta) return null;
  return {
    campaignName: meta.name,
    control: meta.recordingControl,
    dmId: meta.dmId,
    memberIds: new Set(holders.memberIds),
    adminIds: new Set(holders.adminIds),
  };
}

// Whether that record lets them start and stop the recording.
export function allows(record: RecordingControlRecord, userId: string): boolean {
  return canControlRecording({
    control: record.control,
    userId,
    dmId: record.dmId,
    isMember: record.memberIds.has(userId),
    isAdmin: record.adminIds.has(userId),
  });
}

// For whoever wants to record another campaign while this one is being recorded.
// It is named only to those who may stop it or see where it is recorded.
export function otherRecordingReply(
  record: RecordingControlRecord,
  userId: string,
  seesChannel: boolean,
  wanted: string,
): string {
  const [recorded, other] = [record.campaignName, wanted].map((name) => escapeMarkdown(name));
  if (allows(record, userId)) {
    return `Libby is already recording **${recorded}** in this server. To record **${other}**, use \`/stop\` first.`;
  }
  if (!seesChannel) {
    return `Libby is already recording another campaign in this server. She can record **${other}** once that recording has stopped.`;
  }
  const who = record.control === "dm" ? "the DM" : "the DM or a player";
  return `Libby is already recording **${recorded}** in this server. To record **${other}**, ask ${who} of **${recorded}** to use \`/stop\` first.`;
}

export type RecordingControlCheck =
  | { allowed: true; record: RecordingControlRecord }
  | { allowed: false; reply: string };

function verdict(
  record: RecordingControlRecord | null,
  userId: string,
  action: RecordingAction,
): RecordingControlCheck {
  if (!record) return { allowed: false, reply: "That campaign does not exist in this server." };
  return allows(record, userId)
    ? { allowed: true, record }
    : { allowed: false, reply: recordingRefusal(record.campaignName, record.control, action) };
}

// Whether someone may start a recording, or stop one that isn't running here.
// The caller has already made sure the campaign belongs to this server.
export async function checkRecordingControl(
  userId: string,
  campaignId: string,
  action: RecordingAction,
): Promise<RecordingControlCheck> {
  return recordingControlCheck(campaignId, action)(userId);
}

// The same for several people, who are all checked against one read. It begins
// with the first of them, so however many ask meanwhile, they don't take longer.
export function recordingControlCheck(
  campaignId: string,
  action: RecordingAction,
): (userId: string) => Promise<RecordingControlCheck> {
  let reading: ReturnType<typeof loadRecordingControl> | null = null;
  return async (userId) =>
    verdict(await (reading ??= loadRecordingControl(campaignId)), userId, action);
}

// The check behind /stop and the notice's Stop recording button. Stopping must work while the database is down
// or slow: whoever the last record allows may still stop. Anyone else is
// remembered, and the recording stops once the database says that they may.
// To be called before anything is waited for: the request is on disk from here
// until it is refused, so that the next process knows of it when this one ends
// first.
export async function checkStopControl(
  userId: string,
  session: { control: RememberedControl },
): Promise<{ allowed: true } | { allowed: false; reply: string }> {
  const refused = session.control.hold(userId);
  try {
    const check = session.control.check(userId);
    const answer = await within(check, CONTROL_WAIT_MS, "checking who may stop");
    if (!answer.allowed) refused();
    return answer;
  } catch (error) {
    console.error("[control] could not check who may stop, going by the last answer:", error);
  }
  const record = session.control.record();
  if (record && allows(record, userId)) return { allowed: true };
  const noted = session.control.ask(userId);
  return { allowed: false, reply: uncheckedRefusal(record, noted) };
}

// Promises to remember the request only when a restart wouldn't forget it.
function uncheckedRefusal(record: RecordingControlRecord | null, noted: boolean): string {
  const unsure =
    "Libby can't check right now whether you're allowed to stop this recording." +
    (noted ? " She'll remember that you asked, and stop once she can check that you are." : "");
  if (!record) {
    return `${unsure} Disconnecting her from the voice channel ends it${noted ? " right away" : ""}.`;
  }
  const who =
    record.control === "dm"
      ? `The DM of **${record.campaignName}**`
      : `Anyone she already knows as the DM or a player of **${record.campaignName}**`;
  const can = noted ? "can still stop it right away" : "still can";
  return `${unsure} ${who} ${can}. Disconnecting Libby from the voice channel also ends the recording.`;
}

export interface RememberedControl {
  // The last record read, or null if none could be read yet.
  record: () => RecordingControlRecord | null;
  // Reads the record again, however long that takes.
  refresh: () => Promise<void>;
  // Asks the database whether they may stop it, however long that takes.
  check: (userId: string) => Promise<RecordingControlCheck>;
  // Notes on disk that someone wants the recording stopped, while it is checked
  // whether they may. Returns what takes that back.
  hold: (userId: string) => () => void;
  // Someone wants the recording stopped, whom the database can't say anything
  // about now: checked as soon as it does. Returns whether a restart before that
  // would still know of it.
  ask: (userId: string) => boolean;
  stop: () => void;
}

export interface AskedToStop {
  // Remembers on disk who asked, for a restart before the database is back.
  // Returns whether the disk took it.
  note: (userId: string) => boolean;
  // Only these still wait for an answer. The others may not stop it.
  keep: (userIds: string[]) => void;
  // One of them may.
  stop: () => void;
  // The record was read again.
  onRead?: () => void;
}

export const CONTROL_REFRESH_MS = 60_000;
export const CONTROL_FIRST_READ_MS = 5_000;

// Keeps who may stop a recording at hand while it runs, read again every
// minute, so changed roles count too. Without a first record, or while someone
// waits for an answer, it asks more often. Everyone shares one read at a time,
// so a database that is slow or hangs isn't asked again and again meanwhile.
export function rememberRecordingControl(
  campaignId: string,
  initial: RecordingControlRecord | null,
  asked: AskedToStop,
): RememberedControl {
  let record = initial;
  let stopped = false;
  let begun = 0;
  let reading: ReturnType<typeof startRead> | null = null;
  let timer: ReturnType<typeof setTimeout>;
  // By how many reads had begun when they asked. A read that began earlier may
  // have missed a role they just got, so its "no" doesn't count.
  const askers = new Map<string, number>();
  // Each /stop that is being checked, by who sent it.
  const held = new Map<symbol, string>();
  const keepOnDisk = () => asked.keep([...new Set([...askers.keys(), ...held.values()])]);
  const schedule = () => {
    clearTimeout(timer);
    if (stopped) return;
    const often = !record || askers.size > 0;
    const refresh = () => void read().catch(() => {});
    timer = setTimeout(refresh, often ? CONTROL_FIRST_READ_MS : CONTROL_REFRESH_MS);
  };
  const read = () => (reading ??= startRead());
  const startRead = async (): Promise<{
    found: RecordingControlRecord | null;
    nth: number;
  }> => {
    const nth = ++begun;
    try {
      const found = await loadRecordingControl(campaignId);
      record = found ?? record;
      if (!stopped) {
        answer(found, nth);
        asked.onRead?.();
      }
      return { found, nth };
    } catch (error) {
      console.error("[control] could not read who may stop, keeping the last answer:", error);
      // Again, in case the disk refused it.
      if (!stopped) for (const userId of askers.keys()) asked.note(userId);
      throw error;
    } finally {
      reading = null;
      schedule();
    }
  };
  const answer = (found: RecordingControlRecord | null, nth: number) => {
    if (askers.size === 0) return;
    if (found && [...askers.keys()].some((userId) => allows(found, userId))) {
      askers.clear();
      asked.stop();
      return;
    }
    const waiting = askers.size;
    for (const [userId, before] of askers) if (nth > before) askers.delete(userId);
    if (askers.size < waiting) keepOnDisk();
  };
  schedule();
  return {
    record: () => record,
    refresh: async () => {
      const before = begun;
      while ((await read()).nth <= before);
    },
    check: async (userId) => {
      const before = begun;
      for (;;) {
        const { found, nth } = await read();
        const check = verdict(found, userId, "stop");
        if (check.allowed || nth > before) return check;
      }
    },
    hold: (userId) => {
      const request = Symbol(userId);
      held.set(request, userId);
      asked.note(userId);
      return () => {
        held.delete(request);
        keepOnDisk();
      };
    },
    ask: (userId) => {
      if (!askers.has(userId)) askers.set(userId, begun);
      for (const [request, by] of held) if (by === userId) held.delete(request);
      // A read under way schedules the next one itself.
      if (!reading) schedule();
      return asked.note(userId);
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
