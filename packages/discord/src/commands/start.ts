import {
  escapeMarkdown,
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type ClientUser,
  type VoiceBasedChannel,
} from "discord.js";
import { getCampaignsForGuild } from "@rainbot/db";
import {
  SessionTakenError,
  StartAttempt,
  StartEndedError,
  type StartEnd,
} from "../start-attempt.ts";
import { openRecording } from "../open-recording.ts";
import { isGatewayUp } from "../gateway.ts";
import { isRefusedByDiscord, postToChannel, postUntilSent } from "../post-retry.ts";
import { tryResumeNow } from "../pending-recovery.ts";
import { getActiveSession, noteStartedHere, type RecordingSession } from "../recording.ts";
import { attachRecordingSession } from "../session.ts";
import { campaignAutocomplete } from "./autocomplete.ts";
import { pickCampaign } from "./pick-campaign.ts";
import { announce, deferPrivately, privately } from "./replies.ts";
import { ALREADY_STOPPED_REPLY } from "./stop-button.ts";
import {
  allows,
  checkRecordingControl,
  CONTROL_WAIT_MS,
  otherRecordingReply,
  type RecordingControlRecord,
} from "./recording-control.ts";
import { within } from "../within.ts";
import { recordingNotice, startedReply } from "../recording-notice.ts";
import { postStartNotice } from "../start-notice.ts";
import { WEB_URL } from "../env.ts";
import { readStartNote } from "./dm-access.ts";
import {
  closeFailedStart,
  forgetFailedStart,
  noteFailedStart,
  retryFailedStarts,
} from "../failed-start.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { checkRecordingsFolder } from "../recordings-check.ts";
import { NoRecordingsDirError, pickRecordingsDir } from "../recordings-dir.ts";
import { nameRecordingsDisk } from "../clip-folder.ts";

const ALREADY_RECORDING_REPLY =
  "A recording has already started in this server. To record something else, use `/stop` first.";

export const NO_FOLDER_REPLY =
  "Libby can't save audio right now, so she didn't start recording. Nothing was recorded. She's looking into it. Please try `/start` again later.";
const ALREADY_JOINING_REPLY =
  "Someone already used `/start`. Libby is still trying to get into the voice channel, so she isn't recording yet. She'll post a message once she is.";
export const NOT_ALLOWED_REPLY =
  "Libby isn't allowed into your voice channel. Give her the View Channel and Connect permissions there, then use `/start` again.";
export const FULL_REPLY =
  "Your voice channel is full, so Libby can't join. Make room for her or raise the user limit, then use `/start` again.";

// How long Libby may take to get into voice before the person hears of it.
export const SLOW_JOIN_MS = 10_000;
// How long before the whole table hears of it.
export const SLOW_JOIN_PUBLIC_MS = 2 * 60_000;
export const stillJoiningMessage = (campaignName: string) =>
  `⚠️ Libby still can't get into the voice channel, so **${escapeMarkdown(campaignName)}** isn't being recorded. She'll keep trying as long as someone is in the channel.`;
export const JOINING_REPLY =
  "Libby can't get into the voice channel yet, so she isn't recording. She'll keep trying, and will post here once she's recording.";
export const WAITING_REPLY =
  "Libby can't reach her records right now, so she isn't recording yet. She'll keep trying for 2 minutes, and will post here once she's recording.";
export const ENDED_REPLIES: Record<StartEnd, string> = {
  away: "Libby still can't reach her records, so she has stopped trying. Nothing was recorded. Please try `/start` again in a few minutes.",
  stopped: "Someone used `/stop`, so Libby didn't start recording. Nothing was recorded.",
  empty: "Everyone left the voice channel, so Libby didn't start recording. Nothing was recorded.",
  // While she waits, she can only be there from before a restart, or because of
  // another /start that recorded first.
  removed:
    "Libby was disconnected from the voice channel, so she didn't start recording. Nothing was recorded.",
  gone: "Libby is no longer in this server, so she didn't start recording. Nothing was recorded.",
  unjoinable:
    "Libby couldn't get into the voice channel, so she has stopped trying. Nothing was recorded. Use `/start` to try again.",
  denied:
    "Libby is no longer allowed into the voice channel, so she didn't start recording. Nothing was recorded. Give her the View Channel and Connect permissions there, then use `/start` again.",
  closed:
    "This recording was stopped before Libby got into the voice channel. Nothing was recorded.",
};

const NO_VOICE_REPLY = "You must be in a voice channel to use this command.";
const noEntryReply = (name: string, waitsIn: string) =>
  `Libby can't get into your voice channel, so she's still waiting for **${escapeMarkdown(name)}** in <#${waitsIn}>. Make sure she's allowed to join yours and that it isn't full, then use \`/start\` again.`;
const stillTryingReply = (name: string) =>
  `Libby can't get into your voice channel yet, so nothing is being recorded. She keeps trying, and will say so once she's recording **${escapeMarkdown(name)}** again.`;

// Why Libby couldn't even try to join, as far as she can tell.
function whyNotJoinable(channel: VoiceBasedChannel, bot: ClientUser | null): string | null {
  // Null when her own member isn't cached. Then Discord decides, and also while
  // what she knows of the server may be old.
  const allowed = bot && channel.permissionsFor(bot);
  if (!allowed || !isGatewayUp(channel.guild)) return null;
  if (!allowed.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
    return NOT_ALLOWED_REPLY;
  }
  const hasPlace = channel.members.has(bot.id) || allowed.has(PermissionFlagsBits.MoveMembers);
  return channel.full && !hasPlace ? FULL_REPLY : null;
}

// Names the session's directory too, so two at the same moment must differ.
let lastSessionId = 0;
function newSessionId(): string {
  lastSessionId = Math.max(Date.now(), lastSessionId + 1);
  return lastSessionId.toString();
}

// Null when another process records.
const alreadyStartedReply = (live: RecordingSession | null) =>
  live && !live.inVoice ? ALREADY_JOINING_REPLY : ALREADY_RECORDING_REPLY;

interface Started {
  campaignId: string;
  campaignName: string;
  sessionId: string;
  runId: string;
  startedAt: Date;
  // The voice channel.
  channelId: string;
  // As it was when recording began: it may have ended since.
  session: RecordingSession | null;
}

// She already waits for the people of the campaign to record.
interface Waits {
  waiting: RecordingSession;
  campaignName: string;
}

interface Request {
  campaign: { id: string; name: string };
  record: RecordingControlRecord;
}

const recordsNow = (guildId: string) => {
  const active = getActiveSession(guildId);
  return active !== null && !active.isWaiting();
};

// The campaign to record, once it is certain that this person may start it.
async function readRequest(
  interaction: ChatInputCommandInteraction,
  guildId: string,
): Promise<Request | { reply: string }> {
  const asked = interaction.options.getString("campaign");
  const picked = pickCampaign(await getCampaignsForGuild(guildId), asked);
  const records = recordsNow(guildId);
  const live = getActiveSession(guildId);
  if ("reply" in picked) return records ? { reply: alreadyStartedReply(live) } : picked;
  const { campaign } = picked;
  if (records && live?.campaignId === campaign.id) return { reply: alreadyStartedReply(live) };
  const control = await checkRecordingControl(interaction.user.id, campaign.id, "start");
  return control.allowed ? { campaign, record: control.record } : control;
}

// The same while Libby records, when nobody has to wait for the database.
async function readWhileRecording(
  interaction: ChatInputCommandInteraction,
  guildId: string,
): Promise<Request | { reply: string }> {
  const reading = readRequest(interaction, guildId);
  try {
    return await within(reading, CONTROL_WAIT_MS, "reading which campaign was to be recorded");
  } catch (error) {
    if (!recordsNow(guildId)) throw error;
    console.error("[start] could not read which campaign was to be recorded:", error);
    return { reply: alreadyStartedReply(getActiveSession(guildId)) };
  }
}

// To go on with a session Libby waits for, the database isn't needed: whoever the
// last record allows may do so. Null when that isn't what they picked, or it is
// up to the database.
async function findWaiting(
  interaction: ChatInputCommandInteraction,
  guildId: string,
): Promise<Waits | null> {
  const waiting = getActiveSession(guildId);
  if (!waiting?.isWaiting()) return null;
  if (interaction.options.getString("campaign") !== waiting.campaignId) return null;
  try {
    await within(waiting.control.refresh(), CONTROL_WAIT_MS, "checking who may start");
  } catch (error) {
    console.error("[start] could not check who may start, going by the last answer:", error);
  }
  const record = waiting.control.record();
  if (!record || !allows(record, interaction.user.id)) return null;
  if (getActiveSession(guildId) !== waiting || !waiting.isWaiting()) return null;
  return { waiting, campaignName: record.campaignName };
}

// Which recording is in the way of this one.
function recordingReply(
  interaction: ChatInputCommandInteraction,
  active: RecordingSession | null,
  campaign: { id: string; name: string },
): string {
  const record = active?.control.record();
  if (!active?.inVoice || !record || campaign.id === active.campaignId) {
    return alreadyStartedReply(active);
  }
  const userId = interaction.user.id;
  const channel = interaction.guild?.channels.cache.get(active.voiceChannelId());
  const seen = channel?.permissionsFor(userId)?.has(PermissionFlagsBits.ViewChannel) === true;
  return otherRecordingReply(record, userId, seen, campaign.name);
}

// For the campaign whose people Libby waits for: goes on with that session.
async function carryOn(
  interaction: ChatInputCommandInteraction,
  active: RecordingSession,
  name: string,
): Promise<void> {
  const { client, channelId, guildId, user } = interaction;
  const theirs = interaction.guild?.voiceStates.cache.get(user.id)?.channelId ?? null;
  const before = active.voiceChannelId();
  const carried = await active.carryOn(user.id, theirs);
  if (carried.outcome !== "recording") {
    const replies = {
      unseen: NO_VOICE_REPLY,
      refused: noEntryReply(name, active.voiceChannelId()),
      later: stillTryingReply(name),
      ended: ALREADY_STOPPED_REPLY,
    };
    await interaction.editReply(replies[carried.outcome]);
    return;
  }
  const now = active.voiceChannelId();
  const others =
    now !== before
      ? ` Everyone in <#${now}> is being recorded.`
      : carried.othersTold
        ? " Everyone in the voice channel is being recorded."
        : "";
  const message = `Libby was waiting for **${escapeMarkdown(name)}**, so she's carrying on with the same session.${others}`;
  const posted = await announce(interaction, message).catch((error: unknown) => {
    console.error("[start] could not answer:", error);
    return null;
  });
  // Nobody is recorded without being told, so the voice channel gets it when
  // the channel of the command refuses it.
  const sessionId = active.sessionId;
  const wanted = () => getActiveSession(guildId ?? "")?.sessionId === sessionId;
  for (const id of new Set([...(posted ? [] : [channelId, now]), ...carried.tell])) {
    if (posted && id === channelId) continue;
    void postUntilSent(`that ${sessionId} carries on`, () => postToChannel(client, id, message), {
      wanted,
      hopeless: isRefusedByDiscord,
    });
  }
}

// Gets Libby to record, or says why she won't. While the database is away it
// tries again for a while.
async function startRecording(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  // Null when Discord shows them in none, though Libby waits for a session's people.
  voiceChannel: VoiceBasedChannel | null,
  attempt: StartAttempt,
): Promise<Started | Waits | { reply: string }> {
  // Made here, so that both ids are known when the reply to the insert is lost,
  // and the same for every try, unless another /start took that session over.
  const newIds = (root: string) => {
    const sessionId = newSessionId();
    noteStartedHere(sessionId);
    const sessionDir = path.join(root, guildId, sessionId);
    return { guildId, sessionId, runId: randomUUID(), sessionDir };
  };
  // Where it is recorded, chosen once: a session's files stay together.
  let root: string | null = null;
  let ids: ReturnType<typeof newIds> | null = null;
  let mayBeOpen = false;
  let started: Started | null = null;

  const tryOnce = async (): Promise<Started | Waits | { reply: string }> => {
    // A recording from before a restart may still be waiting to be resumed: that
    // comes first, and no later than now.
    await tryResumeNow(guildId);
    const waits = await findWaiting(interaction, guildId);
    if (waits) return waits;
    const live = getActiveSession(guildId);
    if (live && !live.inVoice) return { reply: alreadyStartedReply(live) };
    // Not while she waits: going on with that session has its own rules (carryOn).
    const notJoinable =
      !live && voiceChannel && whyNotJoinable(voiceChannel, interaction.client.user);
    if (notJoinable) return { reply: notJoinable };
    try {
      root ??= await pickRecordingsDir(guildId);
    } catch (error) {
      if (!(error instanceof NoRecordingsDirError)) throw error;
      console.error("[start] can't begin a recording:", error);
      // Going on with a session she waits for needs none.
      if (!live) return { reply: NO_FOLDER_REPLY };
    } finally {
      // For the failures page. Nothing waits for it.
      void checkRecordingsFolder();
    }
    const chosen = root;
    return attempt.asking(() => open(chosen));
  };

  // Without a folder there is no new recording.
  const open = async (folder: string | null): Promise<Started | Waits | { reply: string }> => {
    // Any other session is only being saved, which goes on in the background.
    if (!getActiveSession(guildId)) retryFailedStarts(guildId);

    const read = recordsNow(guildId) ? readWhileRecording : readRequest;
    const request = await read(interaction, guildId);
    if ("reply" in request) return request;
    const { campaign, record } = request;
    const campaignId = campaign.id;
    const { campaignName } = record;
    attempt.allow((userId) => allows(record, userId));

    attempt.check();
    const active = getActiveSession(guildId);
    if (active && !active.isWaiting()) {
      return { reply: recordingReply(interaction, active, campaign) };
    }
    if (active?.campaignId === campaignId) return { waiting: active, campaignName };
    if (!voiceChannel) return { reply: NO_VOICE_REPLY };
    // Again, as the session of another campaign may end for this one below.
    const notJoinable = whyNotJoinable(voiceChannel, interaction.client.user);
    if (notJoinable) return { reply: notJoinable };
    if (!folder) return { reply: NO_FOLDER_REPLY };
    const channelId = voiceChannel.id;
    ids ??= newIds(folder);
    const { sessionId, runId, sessionDir } = ids;
    const wasUnsure = mayBeOpen;
    mayBeOpen = true;
    // From here on the session may be saved without Libby knowing. Should she
    // restart before she is in voice, recovery must not begin to record, but say
    // so (attachRecordingSession removes the note).
    noteFailedStart(ids, "underway");
    const opened = await openRecording(
      interaction.client,
      {
        id: sessionId,
        runId,
        guildId,
        channelId,
        notificationChannelId: interaction.channelId,
        campaignId,
        sessionDir,
        recordingsDisk: nameRecordingsDisk(folder),
      },
      () => {
        attempt.check();
        const startedAt = new Date();
        attachRecordingSession(
          interaction.client,
          voiceChannel,
          guildId,
          channelId,
          sessionId,
          runId,
          sessionDir,
          campaignId,
          null,
          startedAt,
          record,
          interaction.user.id,
        );
        // Looked up now: it may have ended by the time the notice is posted.
        const session = getActiveSession(guildId);
        attempt.close(session);
        started = { campaignId, campaignName, sessionId, runId, startedAt, session, channelId };
      },
      // Libby waits for people who left: she needn't when others want to record.
      async (waiting, check) => {
        if (waiting.campaignId === campaignId) return false;
        try {
          return await waiting.makeWay(() => {
            check();
            attempt.check();
          });
        } catch (error) {
          // Before this try wrote anything.
          mayBeOpen = wasUnsure;
          if (!mayBeOpen) forgetFailedStart(sessionDir);
          throw error;
        }
      },
    ).catch((error: unknown) => {
      if (error instanceof SessionTakenError) {
        closeFailedStart({ guildId, sessionId, runId, sessionDir });
        ids = null;
        mayBeOpen = false;
      }
      throw error;
    });
    if (opened && started) return started;
    // Someone else's /start was first, and this try wrote nothing.
    mayBeOpen = wasUnsure;
    if (!mayBeOpen) forgetFailedStart(sessionDir);
    return { reply: recordingReply(interaction, getActiveSession(guildId), campaign) };
  };

  try {
    return await attempt.whenReachable(tryOnce);
  } finally {
    // The session may be open with nothing recording it, also when the answer to
    // an earlier try was lost. This doesn't wait: the database may be down.
    if (mayBeOpen && ids && !started) closeFailedStart(ids);
  }
}

// Says why Libby didn't record: in a new message when she had said that she
// waits, since an edit is easily missed. When that couldn't be posted, Discord
// puts the new message in its place. Never rejects.
async function sayEnded(
  interaction: ChatInputCommandInteraction,
  { waited, waitingPosted }: { waited: boolean; waitingPosted: boolean },
  reply: string,
): Promise<boolean> {
  const send = () =>
    waited ? interaction.followUp(privately(reply)) : interaction.editReply(reply);
  try {
    await send().catch((error: unknown) => {
      console.error("[start] could not say that nothing was recorded, trying once more:", error);
      return send();
    });
  } catch (error) {
    console.error("[start] could not say that nothing was recorded:", error);
    return false;
  }
  // It says that Libby keeps trying.
  if (waitingPosted) await interaction.deleteReply().catch(() => undefined);
  return true;
}

// Tells the person who ran /start something, whatever Discord makes of it: that
// must not keep Libby from recording. Returns whether they were told.
async function answer(
  interaction: ChatInputCommandInteraction,
  reply: Parameters<ChatInputCommandInteraction["editReply"]>[0],
): Promise<boolean> {
  try {
    await interaction.editReply(reply);
    return true;
  } catch (error) {
    console.error("[start] could not answer:", error);
    return false;
  }
}

// Waits until Libby is in voice, for as long as she tries, and says so when it
// takes long. False when she never got in, which people were then told. Never
// rejects.
async function untilInVoice(
  interaction: ChatInputCommandInteraction,
  campaignName: string,
  session: RecordingSession,
  // Whether the answer says already that she waits.
  waitingPosted: boolean,
): Promise<boolean> {
  let over = false;
  let toldPerson = null as Promise<boolean> | null;
  let toldTable = false;
  const about = `why ${session.sessionId} isn't recording`;
  const sayJoining = async () => {
    let takeBack: Awaited<ReturnType<typeof session.post>>;
    const post = async () => (takeBack = await session.post(stillJoiningMessage(campaignName)));
    await postUntilSent(about, post, { wanted: () => !over, hopeless: isRefusedByDiscord });
    // Posted so slowly that this is settled, and what came of it was said.
    if (over && takeBack) {
      await postUntilSent(`${about}, taking it back`, takeBack, { hopeless: isRefusedByDiscord });
    }
  };
  const slow = setTimeout(() => (toldPerson = answer(interaction, JOINING_REPLY)), SLOW_JOIN_MS);
  const verySlow = setTimeout(() => {
    toldTable = true;
    void sayJoining();
  }, SLOW_JOIN_PUBLIC_MS);
  const never = await session.joined;
  over = true;
  clearTimeout(slow);
  clearTimeout(verySlow);
  // So that it can't come after what is said next.
  const posted = (await toldPerson) || waitingPosted;
  if (!never) return true;
  console.log(`[start] session ${session.sessionId} never got into voice: ${never}`);
  const waited = toldPerson !== null || waitingPosted;
  const reason = ENDED_REPLIES[never];
  const told = await sayEnded(interaction, { waited, waitingPosted: posted }, reason);
  // Also when Discord no longer takes an answer to the command.
  if (toldTable || !told) {
    void postUntilSent(about, () => session.post(reason), { hopeless: isRefusedByDiscord });
  }
  return false;
}

export const start = {
  data: new SlashCommandBuilder()
    .setName("start")
    .setDescription("Join your voice channel and start recording")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) =>
      option
        .setName("campaign")
        .setDescription("Which campaign to record. Not needed if this server has only one")
        .setRequired(false)
        .setAutocomplete(true),
    ),
  autocomplete: campaignAutocomplete,
  handler: async (interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }

    const { guildId, guild } = interaction;
    const channelId = guild?.voiceStates.cache.get(interaction.user.id)?.channelId;
    const voiceChannel = channelId
      ? (guild?.channels.cache.get(channelId) as VoiceBasedChannel | undefined)
      : undefined;
    // Discord may not show yet that someone from the session she waits for is back.
    const unseen = guild && !channelId && getActiveSession(guildId)?.isWaiting();
    if (!guild || (!voiceChannel && !unseen)) {
      let reply = "Libby couldn't find your voice channel. Rejoin it and try `/start` again.";
      if (!guild) reply = "This command only works in a server Libby has joined.";
      else if (!channelId) reply = NO_VOICE_REPLY;
      await interaction.reply(privately(reply));
      return;
    }

    let waitingPosted = false;
    const attempt = new StartAttempt(
      interaction.client,
      guildId,
      voiceChannel ?? null,
      async () => {
        waitingPosted = await answer(interaction, WAITING_REPLY);
      },
    );
    let started: Started | Waits | { reply: string };
    try {
      // Acknowledge before any database work: Discord drops an interaction that
      // isn't answered within 3 seconds. The deferred reply is private so the
      // validation errors below stay private; success is announced publicly. When
      // that fails, Libby starts all the same: the notice says so.
      await deferPrivately(interaction);
      started = await startRecording(interaction, guildId, voiceChannel ?? null, attempt);
    } catch (error) {
      if (!(error instanceof StartEndedError)) throw error;
      console.log(`[start] not recording in ${guildId}: ${error.reason}`);
      const { waited } = attempt;
      // Unless people of the session she waited for came back meanwhile.
      const records = /away|empty/.test(error.reason) && recordsNow(guildId);
      const reply = records
        ? alreadyStartedReply(getActiveSession(guildId))
        : ENDED_REPLIES[error.reason];
      await sayEnded(interaction, { waited, waitingPosted }, reply);
      return;
    } finally {
      attempt.close();
    }
    if ("reply" in started) {
      // It may name campaigns, whose names can hold a mention.
      await answer(interaction, { content: started.reply, allowedMentions: { parse: [] } });
      return;
    }
    if ("waiting" in started) {
      await carryOn(interaction, started.waiting, started.campaignName);
      return;
    }
    const { campaignId, campaignName, sessionId, runId, session, channelId: at } = started;
    // Read only now that there is a session, and never waited for before Libby
    // records: billing never refuses or delays a recording, it only adds a line
    // about the recap.
    const startNote = readStartNote(campaignId);
    // Not before: people would think that they are being recorded.
    if (session && !(await untilInVoice(interaction, campaignName, session, waitingPosted))) return;
    const startedAt = session?.startedAt ?? started.startedAt;

    const { note, waits } = await startNote;
    const input = {
      campaignId,
      campaignName,
      sessionId,
      voiceChannelId: at,
      startedBy: interaction.user.id,
      startedAt,
      webUrl: WEB_URL,
      note,
      waits,
    };
    const posted = {
      guildId,
      sessionId,
      runId,
      channelId: interaction.channelId,
      voiceChannelId: at,
      session,
    };
    await postStartNotice(interaction, recordingNotice(input), posted, startedReply(input));
  },
};
