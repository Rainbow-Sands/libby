import {
  entersState,
  joinVoiceChannel,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
  type DiscordGatewayAdapterCreator,
  type DiscordGatewayAdapterImplementerMethods,
  type JoinVoiceChannelOptions,
  type PlayerSubscription,
  type CreateVoiceConnectionOptions,
} from "@discordjs/voice";
import { OLD_PLACE_LIMIT_MS, OldVoicePlace } from "./old-voice-place.ts";
import { escapeMarkdown } from "discord.js";
import { postUntilSent } from "./post-retry.ts";
import type { CompanyFound } from "./session-company.ts";
import { momentAgo, msSince } from "./time-passed.ts";

export type RecordingVoiceConnection = ReturnType<typeof joinVoiceChannel>;

// joinVoiceChannel returns the guild's existing connection if one was never
// destroyed, so replace this module's listener rather than stacking another.
const errorListeners = new WeakMap<RecordingVoiceConnection, (error: Error) => void>();

// What Discord has said about the bot's own place in voice, per connection.
interface BotPresence {
  // Discord has put the bot in a channel on this connection. Until then a
  // voice state without a channel is about the connection before it (the
  // leave of a recording stopped just before this one started).
  joined: boolean;
  // Someone took the bot out of the channel, or deleted it. Never unset: a
  // rejoin already on its way when that happened can still put the bot back
  // in voice, and it must not record there.
  removed: boolean;
  onRemoved: (() => void) | null;
  // The gateway session the bot was on when Discord last had it in a channel.
  gatewaySession: string | null;
  // Whether that is the one it is on now. Also when either isn't known.
  isCurrent: () => boolean;
  // The session id Discord gave that place.
  voiceSession: string | null;
  // Whether Discord may still drop that place by itself.
  place: OldVoicePlace;
  // The bot was put in voice under an older gateway session, which Discord may
  // drop by itself some time after a new one began. Not taken for a removal.
  onSessionExpired: (() => void) | null;
  // Discord says that the bot left, which may be the answer to its own leave from
  // the recording before. Decided within OWN_LEAVE_MS.
  unsureLeft: boolean;
  onUnsureLeft: (() => void) | null;
  // Discord has the bot in a channel after all.
  isThere: () => void;
  onThere: (() => void) | null;
  gatewayUp: () => boolean;
  // It asked to join, and Discord hasn't put it in a channel since.
  asked: boolean;
  // Nobody could have been recorded yet, so asking once more can wait.
  joining: boolean;
  // Taken for a removal only because no answer came.
  guessed: boolean;
}

// When a recording of this process left voice, by server, though it had just asked
// to join. A recording that takes over right away hears both answers, and the first
// looks like the answer to its own request.
const ownLeaves = new Map<string, number>();
// How long Discord may take to say so, and then to answer the request to join
// that followed.
const OWN_LEAVE_MS = 5_000;
const LOOK_AT_GATEWAY_MS = 1_000;

/** For tests, which reuse a server within that time. */
export const forgetOwnLeaves = () => ownLeaves.clear();

// @discordjs/voice asks to join again the moment a connection closes, also when
// the voice server refuses every one, which would use up what the shard may
// send. It gets one try of its own in this long; after that it is told the
// gateway is unavailable, and only the supervisor's backoff rejoins.
const LIBRARY_REJOIN_EVERY_MS = 30_000;
// Set while this module asks to join, not the library.
let joiningHere = false;
function joinHere<T>(join: () => T): T {
  joiningHere = true;
  try {
    return join();
  } finally {
    joiningHere = false;
  }
}
const presences = new WeakMap<RecordingVoiceConnection, BotPresence>();

/**
 * Joins a voice channel for a recording session.
 *
 * `VoiceConnection` re-emits networking and DAVE failures as `error`, and an
 * `error` event with no listener throws, which would take down the whole bot
 * (every guild) over one voice hiccup. Log it with the session ids instead.
 */
export function joinRecordingVoiceChannel(
  options: JoinVoiceChannelOptions & CreateVoiceConnectionOptions,
  sessionId: string,
  // The gateway session the bot is on now, or null if it isn't known.
  currentGatewaySession: () => string | null = () => null,
): RecordingVoiceConnection {
  let unsureTimer: ReturnType<typeof setTimeout> | undefined;
  const presence: BotPresence = {
    joined: false,
    removed: false,
    onRemoved: null,
    gatewaySession: null,
    isCurrent: () => {
      const current = currentGatewaySession();
      return (
        current === null || presence.gatewaySession === null || presence.gatewaySession === current
      );
    },
    voiceSession: null,
    place: new OldVoicePlace(),
    onSessionExpired: null,
    unsureLeft: false,
    onUnsureLeft: null,
    isThere: () => {
      if (!presence.unsureLeft) return;
      clearTimeout(unsureTimer);
      presence.unsureLeft = false;
      presence.onThere?.();
    },
    onThere: null,
    gatewayUp: () => true,
    asked: false,
    joining: false,
    guessed: false,
  };
  let libraryJoinedAt: number | null = null;
  const mayJoin = () => {
    // It would bring back a bot that someone removed, and hide that.
    if (presence.unsureLeft) return false;
    // Once it has asked twice, a leave can't be taken for its own any more.
    if (presence.joining && requests > 0 && ownLeaveIsDue()) return false;
    if (joiningHere) return true;
    const now = performance.now();
    if (libraryJoinedAt !== null && now - libraryJoinedAt < LIBRARY_REJOIN_EVERY_MS) return false;
    libraryJoinedAt = now;
    return true;
  };
  let requests = 0;
  const ownLeaveIsDue = () => {
    const since = ownLeaves.get(options.guildId);
    return since !== undefined && performance.now() - since < OWN_LEAVE_MS;
  };
  // Whether it may be the leave that this process asked for. Counts once. After a
  // second request to join, the answer to that one could hide a removal.
  const isOwnLeave = () => {
    const due = ownLeaveIsDue();
    ownLeaves.delete(options.guildId);
    return requests < 2 && due;
  };
  const remove = () => {
    presence.unsureLeft = false;
    presence.removed = true;
    presence.onRemoved?.();
  };
  const waitForAnswer = (leftMs = OWN_LEAVE_MS) => {
    unsureTimer = setTimeout(() => {
      // Without the gateway no answer can come, and it gets the whole time once
      // that is back, which may have been at any time since the last look.
      if (!presence.gatewayUp()) waitForAnswer(OWN_LEAVE_MS + LOOK_AT_GATEWAY_MS);
      else if (leftMs > LOOK_AT_GATEWAY_MS) waitForAnswer(leftMs - LOOK_AT_GATEWAY_MS);
      else {
        presence.guessed = true;
        remove();
      }
    }, LOOK_AT_GATEWAY_MS);
  };
  const onVoiceState = (state: { channel_id: string | null; session_id: string }) => {
    if (state.channel_id) {
      presence.joined = true;
      presence.asked = false;
      presence.isThere();
      // Muting or moving the bot leaves the place the old one.
      if (presence.voiceSession === state.session_id) return;
      presence.voiceSession = state.session_id;
      presence.gatewaySession = currentGatewaySession();
      presence.place.renewed();
      return;
    }
    // Being put in a channel after this is a new place, whatever its id.
    presence.voiceSession = null;
    const mayBeOwn = isOwnLeave();
    if (!presence.joined || presence.removed || presence.unsureLeft) return;
    const expired = !presence.isCurrent() && presence.place.mayBeDropped();
    console.log(
      `[session] out of voice, taken for ${expired ? "an old gateway session" : "a removal"} — ` +
        `${options.guildId}:${sessionId}, voice state of session ${state.session_id}, ` +
        `joined on gateway session ${presence.gatewaySession}, now on ${currentGatewaySession()}`,
    );
    if (expired) {
      presence.onSessionExpired?.();
      return;
    }
    if (mayBeOwn) {
      // Then the answer to its request to join should follow, and a removal gets none.
      // Discord promises no order. In another one this counts as a removal, and
      // the recording ends.
      presence.unsureLeft = true;
      presence.onUnsureLeft?.();
      waitForAnswer();
      return;
    }
    remove();
  };
  const adapterCreator: DiscordGatewayAdapterCreator = (methods) => {
    const adapter = options.adapterCreator({
      ...methods,
      onVoiceStateUpdate: (state) => {
        methods.onVoiceStateUpdate(state);
        onVoiceState(state);
      },
    });
    return {
      sendPayload: (payload) => {
        if (payload.d.channel_id === null) {
          if (presence.asked) ownLeaves.set(options.guildId, performance.now());
          return adapter.sendPayload(payload);
        }
        const sent = mayJoin() && adapter.sendPayload(payload);
        if (sent) {
          presence.asked = true;
          requests++;
        }
        return sent;
      },
      destroy: () => {
        clearTimeout(unsureTimer);
        adapter.destroy();
      },
    };
  };
  const connection = joinHere(() => joinVoiceChannel({ ...options, adapterCreator }));
  // A connection handed back keeps the presence it was created with.
  if (!presences.has(connection)) presences.set(connection, presence);
  const previous = errorListeners.get(connection);
  if (previous) connection.off("error", previous);
  const listener = (error: Error) => {
    console.error(`[session] voice connection error — ${options.guildId}:${sessionId}:`, error);
  };
  errorListeners.set(connection, listener);
  connection.on("error", listener);
  return connection;
}

export interface VoiceConnectionTimings {
  // How long to give @discordjs/voice to start reconnecting on its own (it
  // does after a channel move or a resumable networking close).
  reconnectGraceMs: number;
  // How long a reconnect or rejoin may take to reach Ready.
  readyTimeoutMs: number;
  // Wait before the next rejoin: doubles per attempt, up to the maximum.
  // Each wait is up to a quarter shorter or longer at random, so the bot's
  // servers don't all rejoin in step.
  rejoinBackoffMs: number;
  maxRejoinBackoffMs: number;
  // The first rejoin waits a random time up to this.
  maxFirstWaitMs: number;
  // How often to look whether the gateway is back while it is down.
  gatewayPollMs: number;
  // How long to wait for stillOpen before rejoining anyway.
  stillOpenTimeoutMs: number;
  // From here on an outage is long: the bot records again only once someone
  // from the session is in the channel.
  longOutageMs: number;
  // An outage this long ends the session.
  maxOutageMs: number;
  // How long Discord may take to answer renewVoiceState before it asks again.
  renewTimeoutMs: number;
}

export const DEFAULT_VOICE_CONNECTION_TIMINGS: VoiceConnectionTimings = {
  reconnectGraceMs: 5_000,
  readyTimeoutMs: 15_000,
  rejoinBackoffMs: 1_000,
  maxRejoinBackoffMs: 30_000,
  maxFirstWaitMs: 1_000,
  gatewayPollMs: 1_000,
  stillOpenTimeoutMs: 5_000,
  longOutageMs: 2 * 60_000,
  maxOutageMs: 6 * 60 * 60_000,
  renewTimeoutMs: 5_000,
};

// A connection that was Ready for less than this goes on with the backoff it had.
const SETTLED_MS = 30_000;

// A new gateway session can begin a little before the voice connection notices
// that it is gone too.
export const NEW_GATEWAY_SESSION_LEAD_MS = 2 * 60_000;

export interface VoiceConnectionSupervisor {
  // Tells the players that recording has paused or resumed. Rejects if that
  // failed. May resolve to a function that takes the message back.
  notify: (message: string) => Promise<(() => Promise<unknown>) | void> | void;
  // Called at most once, when the connection is gone for good: the bot was
  // removed from the channel, the channel is gone, the outage lasted too long
  // or left only people from outside the session, or the connection was
  // destroyed by something other than us. `reason` is a sentence for players.
  onLost: (reason: string) => void;
  // Whether Discord can be asked to let the bot back in right now.
  gatewayUp: () => boolean;
  // The voice channel to rejoin, or why it can't be. Only asked while the
  // gateway is up.
  rejoinable: () => { channelId: string } | { lost: string };
  // Whether the session is still being recorded, asked before each rejoin and
  // before saying that it records again.
  // One that fails or hangs counts as open: a database outage must not keep
  // the bot out of voice.
  stillOpen: () => Promise<boolean>;
  // Called at most once, instead of onLost, when the session was closed
  // elsewhere while the bot was away.
  onClosed: () => void;
  // Who is in the voice channel now, set against who was during the session.
  company: () => CompanyFound;
  // Whether the bot waits for someone from the session to come back, so that
  // finding only other people doesn't end it.
  waitsForPeople?: () => boolean;
  // Nobody may be recorded from now on, until onResumed: who is there has to be
  // checked first. Clips still open must end.
  onUnconfirmed: () => void;
  // Everyone in the channel now is part of the session: it records again.
  // `announced` is whether a message about it goes out.
  onResumed: (announced: boolean) => void;
  // It will be a while before the bot records again (SupervisedVoice.awaySince).
  onAway: () => void;
  // The bot is back from a restart: the same as a new gateway session after an
  // outage since `awaySince`.
  restart?: VoiceRestart;
  // Called once, when Libby can record for the first time. Leave it out for a
  // recording that goes on after a restart. Until then notify isn't called:
  // nobody was told that she records, so there is nothing to take back.
  onJoined?: () => void;
  timings?: Partial<VoiceConnectionTimings>;
}

export interface VoiceRestart {
  // When the bot last held the session.
  awaySince: Date;
  // Named in the return message: a group playing something else in the same
  // channel may have to stop this session.
  campaignName: string;
  // Whether the return message of an earlier restart still stands, so a bot
  // that keeps crashing doesn't repeat it. Asked when recording resumes.
  alreadyAnnounced: () => boolean;
  // Discord took the return message.
  onAnnounced: () => void;
  // The channel is about to be told that nothing is recorded, so the next
  // return has to be announced whatever was said before.
  onWarning: () => void;
}

export interface SupervisedVoice {
  // Stops supervising; call it before destroying the connection yourself.
  stop: () => void;
  // Whether what is heard may be recorded. False after a long outage until
  // someone from the session is in the channel. Finding only other people
  // there ends the session. Ask before recording anyone, and when someone
  // comes or goes.
  mayRecord: () => boolean;
  // Since when nothing is recorded, or null while the bot records. A drop that
  // is mended within seconds doesn't count.
  awaySince: () => Date | null;
  // Discord sent who is in voice afresh (GatewayWatch.onVoiceReplaced). If the
  // bot isn't among them, it has to rejoin, and whether someone removed it
  // isn't known.
  voiceReplaced: (channelId: string | null, lostAt?: number | null) => void;
  // Whether it is recording. Unlike mayRecord, asking changes nothing.
  isRecording: () => boolean;
  // Connects to voice again without leaving the channel, for a connection that
  // brings no audio. Nobody is told unless Libby doesn't get back at once. Returns
  // false if this isn't the moment for it.
  reconnect: () => boolean;
  // The bot was removed from the server.
  guildGone: () => void;
  // Whether the people there belong to the session can't be found out: ends it.
  unsureForGood: () => void;
  // Everyone has left the channel: records nobody until `company` says that
  // someone from the session is back. Voice itself is kept up as usual. Returns
  // whether it was recording until now.
  awaitPeople: () => boolean;
  // Whether it is unknown who came while the bot was away or couldn't see.
  mustCheck: () => boolean;
  // Asks Discord to put the bot in another channel, for the same recording.
  moveTo: (channelId: string) => void;
}

export const VOICE_LOST_WARNING =
  "⚠️ Libby lost the connection to the voice channel and is trying to rejoin. Nothing is being recorded until Libby is back.";
const voiceRejoined = (what: string) =>
  `Libby lost the connection to the voice channel, but is back and ${what} again. Nothing was recorded while Libby was away. To end the recording, use \`/stop\` or disconnect Libby from the channel.`;
// Discord doesn't tell a new gateway session what the last one missed.
const MISSED_STOP_NOTE =
  "If someone already did that while Libby was away, Libby didn't see it, so please do it again.";

// Posted when recording goes on after an outage. `newGatewaySession` is
// whether a /stop or a disconnect during it may have gone unseen.
export function voiceRejoinedMessage(newGatewaySession: boolean): string {
  return newGatewaySession
    ? `${voiceRejoined("recording")} ${MISSED_STOP_NOTE}`
    : voiceRejoined("recording");
}

// Posted when recording goes on after a restart.
export function restartedMessage(campaignName: string): string {
  return `${voiceRejoined(`recording **${escapeMarkdown(campaignName)}**`)} ${MISSED_STOP_NOTE}`;
}

export const REMOVED_REASON = "Libby was disconnected from the voice channel";
// Before anyone could be recorded: either somebody disconnected her, or Discord
// never answered.
export const NO_ANSWER_REASON = "Libby didn't get into the voice channel";
export const DENIED_REASON = "Libby is no longer allowed to join the voice channel";
const CLOSED_REASON = "Libby lost the connection to the voice channel";
export const TOO_LONG_REASON = `${CLOSED_REASON} for more than 6 hours`;
// Has a message of its own (notResumedMessage), not voiceLostNotice.
export const NOT_RESUMED_REASON = "Libby restarted and couldn't get back to recording";
export const STRANGERS_REASON = `${CLOSED_REASON}. Nobody from this session was there when Libby got back`;

// The notice posted once the connection is gone for good and the recording
// has ended; `reason` is what onLost was given. Disconnecting Libby is a way
// to stop recording, so it gets no suggestion to start again. The notice says
// nothing about what was recorded: it is posted while clips may still be
// uploading, and the session may wait before it is processed.
export function voiceLostNotice(reason: string): string {
  let next = " Use `/start` to record again.";
  if (reason === REMOVED_REASON) next = "";
  if (reason === DENIED_REASON) {
    next =
      " To record again, give Libby permission to view and join the channel, then use `/start`.";
  }
  return `⚠️ ${reason}, so the recording has ended.${next}`;
}

const supervisors = new WeakMap<RecordingVoiceConnection, () => void>();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Keeps a recording's voice connection alive.
 *
 * @discordjs/voice leaves a connection Disconnected forever when the bot is
 * kicked, the voice session is invalidated (close 4014), or the gateway
 * adapter is unavailable during a reconnect, and a reconnect it starts itself
 * can stall in Signalling. When the connection leaves Ready this waits briefly
 * for the library to recover by itself, then keeps rejoining while the
 * session is open, with a capped backoff. While the gateway is down there is
 * nobody to ask, so it waits for the gateway and then starts over with short
 * waits. The empty-channel watch, /stop and the caller's other ways of ending
 * a session are what stop it.
 *
 * A bot that someone disconnected from the channel (its own voice state has
 * no channel), removed from the server or no longer allows into the channel
 * is not brought back: those are ways to stop a recording without /stop, so it is
 * reported lost at once.
 *
 * A removal during a gateway outage is heard only if the gateway resumes its
 * session. Even a drop of seconds can end in a new one instead, which says who
 * is in voice now but not what was missed. Unless the bot is still listed in
 * the same channel and its voice connection never dropped, it checks. After a new gateway
 * session, and after any long outage, the bot records again only once someone
 * who was in the channel during the session is there: it waits outside an empty
 * channel, and the session ends if only other people are there. It also ends
 * after six hours away. A Destroyed connection is reported lost straight away.
 *
 * When recording resumes it says so at once, and how to stop it. A bot that keeps
 * crashing says it after the first restart only.
 */
export function superviseVoiceConnection(
  connection: RecordingVoiceConnection,
  label: string,
  {
    notify,
    onLost,
    gatewayUp,
    rejoinable,
    stillOpen,
    onClosed,
    company,
    waitsForPeople = () => false,
    onUnconfirmed,
    onResumed,
    onAway,
    restart,
    onJoined,
    timings,
  }: VoiceConnectionSupervisor,
): SupervisedVoice {
  supervisors.get(connection)?.();
  const t = { ...DEFAULT_VOICE_CONNECTION_TIMINGS, ...timings };
  let stopped = false;
  let recovering = false;
  // The connection was dropped by dropOut, not by the library.
  let droppedHere = false;
  // It was dropped by reconnect, which asks to join again at once.
  let reconnecting = false;

  // When the connection was found not Ready, until the bot records again.
  let outageSince: number | null = restart?.awaySince.getTime() ?? null;
  // The same for how long ago it was. The clock may be set meanwhile, in either
  // direction, so only `awaySince` tells the time of day. All others are from
  // performance.now(), except that a long outage may include the computer's sleep.
  let outageBegan = momentAgo(restart ? Math.max(0, Date.now() - restart.awaySince.getTime()) : 0);
  // After a long outage, or when the bot may have been removed unseen, until
  // someone from the session is in the channel.
  let unconfirmed = restart !== undefined;
  // The same while everyone has left, though nothing was missed.
  let awaiting = false;
  // Whether a /stop or a removal since the bot last recorded may have gone
  // unseen.
  let missed = restart !== undefined;
  // The restart is the only reason for that.
  let onlyRestarted = restart !== undefined;
  // Until recording first resumes after a restart.
  let restarting = restart !== undefined;
  // When Discord last began a new gateway session.
  let newGatewaySessionAt: number | null = null;
  // The same as a time of day.
  let newGatewaySessionSince: number | null = null;
  // Whether the connection was Ready before, and when it last came back.
  let wasReady = connection.state.status === VoiceConnectionStatus.Ready;
  let backAt: number | null = null;
  // Whether anyone could have been recorded yet.
  let joined = !onJoined;
  // Counts outages, so a message about an earlier one isn't posted late.
  let outage = 0;
  // The return message still to be posted, kept if the bot is away again before
  // Discord takes it. `owedId` counts them.
  let owed: "plain" | "note" | null = null;
  // Whether it is about a restart.
  let owedForRestart = false;
  let owedId = 0;
  let saying = false;
  // Rejoins made without the connection settling, for the backoff.
  let attempt = 0;
  let readyAt: number | null = null;
  // Players and the pages are told that nothing is recorded.
  let away = restart !== undefined;
  let saidAway = false;
  const nowAway = () => {
    if (saidAway) return;
    away = saidAway = true;
    onAway();
  };
  let warning: "none" | "posting" | "posted" | "failed" = "none";

  const reachesWithin = async (status: VoiceConnectionStatus, ms: number) => {
    try {
      await entersState(connection, status, ms);
      return true;
    } catch {
      return false;
    }
  };

  // Unlike entersState, over as soon as the attempt has failed.
  const readyWithin = (ms: number) =>
    new Promise<boolean>((resolve) => {
      const settle = (ready: boolean) => {
        clearTimeout(timer);
        connection.off("stateChange", onChange);
        resolve(ready);
      };
      const look = (status: VoiceConnectionStatus) => {
        if (status === VoiceConnectionStatus.Ready) settle(true);
        if (
          status === VoiceConnectionStatus.Disconnected ||
          status === VoiceConnectionStatus.Destroyed
        ) {
          settle(false);
        }
      };
      const onChange = (_old: unknown, now: { status: VoiceConnectionStatus }) => look(now.status);
      const timer = setTimeout(() => settle(false), ms);
      connection.on("stateChange", onChange);
      look(connection.state.status);
    });

  const isDestroyed = () => connection.state.status === VoiceConnectionStatus.Destroyed;
  const isReady = () => connection.state.status === VoiceConnectionStatus.Ready;

  const giveUp = (reason: string) => {
    if (stopped) return;
    stop();
    console.error(`[session] voice connection lost — ${label}: ${reason}`);
    onLost(reason);
  };

  const warn = async () => {
    if (!joined) return;
    warning = "posting";
    const about = outage;
    // Before it is posted: a crash in between costs one message too many.
    restart?.onWarning();
    try {
      const takeBack = await notify(VOICE_LOST_WARNING);
      if (about === outage && warning === "posting") warning = "posted";
      // Posted so slowly that Libby is back already and has said so.
      if (outageSince === null) await takeBack?.();
    } catch (error) {
      console.error(`[session] could not post voice status — ${label}:`, error);
      if (about === outage && warning === "posting") warning = "failed";
    }
  };

  const unconfirm = () => {
    if (unconfirmed) return;
    unconfirmed = true;
    if (!awaiting) onUnconfirmed();
  };
  // Everyone has left. Nobody is recorded until someone from the session is back.
  const awaitPeople = () => {
    if (stopped || awaiting) return false;
    const recorded = isRecording();
    awaiting = true;
    if (!unconfirmed) onUnconfirmed();
    return recorded;
  };
  const outageIsTooLong = () => outageSince !== null && msSince(outageBegan) >= t.maxOutageMs;
  const outageIsLong = () => outageSince !== null && msSince(outageBegan) >= t.longOutageMs;
  // Checked while the bot is away and again the moment it is back.
  const noteLongOutage = () => {
    // Before the first word there is no session yet that someone could be a
    // stranger to, and whoever is there now sees the notice.
    if (joined && outageIsLong()) unconfirm();
  };
  const mayRecord = () => {
    if (stopped || presence?.unsureLeft) return false;
    if (!unconfirmed && !awaiting) {
      if (!joined && !isReady()) return false;
      // Also when it had to wait until it was known that nobody removed the bot.
      if (!joined) join();
      return true;
    }
    // Away, or it can't be told who is there.
    if (!isReady() || (unconfirmed && !gatewayUp())) return false;
    if (outageIsTooLong()) {
      giveUp(TOO_LONG_REASON);
      return false;
    }
    const who = company();
    if (who === "strangers" && !waitsForPeople()) giveUp(STRANGERS_REASON);
    if (who !== "known") return false;
    unconfirmed = awaiting = false;
    resumed();
    return true;
  };

  // Asks until it is settled who is there: a check that comes before the gateway
  // is up can't tell.
  const confirm = async () => {
    const waiting = () =>
      !stopped && isReady() && (!joined || unconfirmed || (awaiting && outageSince !== null));
    while (waiting() && !mayRecord()) {
      nowAway();
      await sleep(t.gatewayPollMs);
    }
  };

  const join = () => {
    joined = true;
    if (presence) presence.joining = false;
    missed = false;
    outageSince = null;
    away = saidAway = false;
    onResumed(true);
    onJoined?.();
  };

  const resumed = () => {
    if (!joined) {
      join();
      return;
    }
    console.log(`[session] recording again — ${label}`);
    // A warning that Libby is away always gets its answer, and a long gap is
    // always told. When she only waited for people to come back, onResumed does it.
    const silent =
      warning === "none" &&
      !outageIsLong() &&
      (onlyRestarted ? restart?.alreadyAnnounced() === true : !missed);
    if (!silent) {
      owed = missed || owed === "note" ? "note" : "plain";
      owedForRestart ||= restarting;
      owedId++;
    }
    restarting = false;
    onlyRestarted = false;
    missed = false;
    outageSince = null;
    warning = "none";
    away = saidAway = false;
    onResumed(!silent);
    void sayBack();
  };

  const isRecording = () =>
    !stopped &&
    joined &&
    outageSince === null &&
    !unconfirmed &&
    !awaiting &&
    !presence?.unsureLeft;
  // Posts the return message that is owed. If the bot is away again before
  // Discord takes it, it is posted on the next return.
  const sayBack = async () => {
    if (saying) return;
    saying = true;
    try {
      const due = () => owed !== null && isRecording();
      while (due()) {
        // Not said for a session an admin stopped while the bot was on its way.
        if (!(await isStillOpen())) {
          if (stopped) return;
          stop();
          onClosed();
          return;
        }
        let sent = false;
        const post = async () => {
          const id = owedId;
          const forRestart = owedForRestart && restart;
          await notify(
            forRestart
              ? restartedMessage(restart.campaignName)
              : voiceRejoinedMessage(owed === "note"),
          );
          sent = true;
          if (forRestart) {
            owedForRestart = false;
            // Taken so late that the bot is away again, which the channel is
            // told too: the next return has to be announced.
            if (isRecording()) restart.onAnnounced();
          }
          if (owedId === id) owed = null;
        };
        await postUntilSent(`the return to voice — ${label}`, post, { wanted: isRecording });
        if (!sent && isRecording()) return;
      }
    } finally {
      saying = false;
    }
  };

  // Runs before anything heard on the connection can be recorded.
  const onReady = () => {
    if (wasReady) backAt = performance.now();
    wasReady = true;
    droppedHere = false;
    readyAt = performance.now();
    if (stopped || (outageSince === null && joined)) return;
    noteLongOutage();
    if (outageIsTooLong()) {
      giveUp(TOO_LONG_REASON);
      return;
    }
    if (!joined || unconfirmed || (awaiting && warning !== "none")) {
      void confirm();
    } else if (awaiting) {
      // Mended, but still nobody to record.
      outageSince = null;
      away = saidAway = false;
    } else if (warning !== "none") {
      resumed();
    } else {
      // A drop the library mended by itself in seconds isn't worth a message.
      outageSince = null;
      away = saidAway = false;
      onResumed(owed !== null);
      void sayBack();
    }
  };

  // Waits before the next attempt, less if there is news: the connection came
  // back by itself, or the gateway went down.
  const pause = async (ms: number) => {
    const until = performance.now() + ms;
    for (let left = ms; left > 0; left = until - performance.now()) {
      await sleep(Math.min(left, t.gatewayPollMs));
      if (stopped || isReady() || !gatewayUp()) return;
    }
  };

  const isStillOpen = async () => {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      deadline = setTimeout(() => resolve(true), t.stillOpenTimeoutMs);
    });
    const asked = Promise.resolve()
      .then(stillOpen)
      .catch((error: unknown) => {
        console.error(`[session] could not check the session before rejoining — ${label}:`, error);
        return true;
      });
    return Promise.race([asked, timedOut]).finally(() => clearTimeout(deadline));
  };

  const rejoin = (channel: string) => {
    try {
      return joinHere(() =>
        connection.rejoin({ channelId: channel, selfDeaf: false, selfMute: false }),
      );
    } catch (error) {
      console.error(`[session] could not ask to rejoin voice — ${label}:`, error);
      return false;
    }
  };

  // Until the connection is Ready, the bot was removed or the session is
  // over. Nothing here counts attempts: only the length of the outage ends a
  // session whose people are still there.
  const rejoinUntilReady = async () => {
    console.warn(`[session] voice connection disconnected, rejoining — ${label}`);
    if (warning === "none" || warning === "failed") void warn();
    nowAway();
    let gatewayWasDown = false;
    const backoff = () => {
      const ms = Math.min(t.rejoinBackoffMs * 2 ** Math.min(attempt - 1, 20), t.maxRejoinBackoffMs);
      return pause(ms * (0.75 + Math.random() / 2));
    };
    // One that comes back only to close again must not start over each time.
    const notReadySince = outageSince === null ? performance.now() : outageBegan.awake;
    if (readyAt === null || notReadySince - readyAt >= SETTLED_MS) attempt = 0;
    if (attempt > 0) await backoff();
    while (!stopped && !isDestroyed() && !isReady()) {
      if (outageIsTooLong()) {
        giveUp(TOO_LONG_REASON);
        return;
      }
      if (!gatewayUp()) {
        gatewayWasDown = true;
        attempt = 0;
        await sleep(t.gatewayPollMs);
        continue;
      }
      if (gatewayWasDown) {
        gatewayWasDown = false;
        // The outage that took the gateway may have kept the warning from
        // being posted, so it is tried once more.
        if (warning === "failed") void warn();
      }
      const target = rejoinable();
      if ("lost" in target) {
        giveUp(target.lost);
        return;
      }
      noteLongOutage();
      if (unconfirmed) {
        const who = company();
        if (who === "strangers" && !waitsForPeople()) {
          giveUp(STRANGERS_REASON);
          return;
        }
        if (who !== "known") {
          // The empty-channel watch ends the session if nobody comes, and the
          // session asks again who belongs to it.
          attempt = 0;
          await sleep(t.gatewayPollMs);
          continue;
        }
      }
      if (attempt === 0) {
        attempt = 1;
        await pause(Math.random() * t.maxFirstWaitMs);
        continue;
      }
      if (!(await isStillOpen())) {
        if (stopped) return;
        stop();
        onClosed();
        return;
      }
      if (stopped || isDestroyed() || isReady()) break;
      // Asked again: a lot can happen while the database answers.
      const now = rejoinable();
      if (!gatewayUp() || "lost" in now) continue;
      if (unconfirmed && company() !== "known") continue;
      const isBack = rejoin(now.channelId) && (await readyWithin(t.readyTimeoutMs));
      if (!isBack) await backoff();
      attempt++;
      if (isBack) break;
    }
  };

  const recover = async () => {
    if (recovering || stopped) return;
    recovering = true;
    try {
      if (reconnecting) {
        // Without the waits below, so that little is missed if somebody begins to talk.
        reconnecting = false;
        const { channelId } = connection.joinConfig;
        if (channelId) rejoin(channelId);
      }
      // Nothing for the library to recover from a connection dropped here.
      const underWay =
        connection.state.status !== VoiceConnectionStatus.Disconnected ||
        (!droppedHere &&
          (await Promise.race([
            reachesWithin(VoiceConnectionStatus.Signalling, t.reconnectGraceMs),
            reachesWithin(VoiceConnectionStatus.Connecting, t.reconnectGraceMs),
          ])));
      droppedHere = false;
      if (underWay && (await readyWithin(t.readyTimeoutMs))) {
        return;
      }
      if (stopped || isDestroyed() || isReady()) return;
      await rejoinUntilReady();
    } finally {
      recovering = false;
      // It dropped again before this finished, when onNotReady did nothing.
      if (!stopped && !isDestroyed() && !isReady()) void sleep(t.gatewayPollMs).then(onNotReady);
    }
  };

  const mayHaveMissed = () => {
    missed = true;
    unconfirm();
    onlyRestarted = false;
  };
  const onNotReady = () => {
    if (stopped) return;
    if (outageSince === null) {
      outageSince = Date.now();
      outageBegan = momentAgo();
      outage++;
      // The drop that ended the gateway session, only noticed now.
      if (
        newGatewaySessionAt !== null &&
        outageBegan.awake - newGatewaySessionAt <= NEW_GATEWAY_SESSION_LEAD_MS
      ) {
        mayHaveMissed();
      }
    }
    void recover().catch((error: unknown) => {
      console.error(`[session] voice reconnect failed — ${label}:`, error);
    });
  };
  // Discord doesn't have the bot in voice, so what the connection still hears
  // may no longer be recorded, and it has to join again.
  const dropOut = () => {
    if (stopped || isDestroyed()) return;
    mayHaveMissed();
    drop();
  };
  const drop = () => {
    if (connection.state.status === VoiceConnectionStatus.Disconnected) return;
    droppedHere = true;
    // As @discordjs/voice does when the adapter is gone: closes the networking.
    const { adapter, subscription } = connection.state as {
      adapter: DiscordGatewayAdapterImplementerMethods;
      subscription?: PlayerSubscription;
    };
    connection.state = {
      status: VoiceConnectionStatus.Disconnected,
      reason: VoiceConnectionDisconnectReason.AdapterUnavailable,
      adapter,
      subscription,
    };
  };
  const reconnect = () => {
    if (!isRecording() || !isReady() || !gatewayUp() || "lost" in rejoinable()) return false;
    // A drop now would count as one in which something may have been missed.
    if (
      newGatewaySessionAt !== null &&
      performance.now() - newGatewaySessionAt <= NEW_GATEWAY_SESSION_LEAD_MS
    ) {
      return false;
    }
    console.warn(`[session] connecting to voice again — ${label}`);
    reconnecting = true;
    drop();
    return true;
  };
  // A bot whose voice connection outlived the gateway session is in voice
  // under the old one, and a removal would look like Discord dropping that
  // session. Asking to join the channel it is in puts it there under the new. It
  // waits for the gateway, looking every second.
  const renewVoiceState = async () => {
    const since = newGatewaySessionAt;
    if (since === null || !presence) return;
    const done = () => stopped || presence.isCurrent() || newGatewaySessionAt !== since;
    while (!done() && performance.now() - since < OLD_PLACE_LIMIT_MS) {
      const channel = connection.joinConfig.channelId;
      let waitMs = t.gatewayPollMs;
      // While it isn't Ready, rejoining does the same.
      if (channel && isReady() && gatewayUp() && rejoin(channel)) waitMs = t.renewTimeoutMs;
      const until = performance.now() + waitMs;
      while (!done() && performance.now() < until) await sleep(t.gatewayPollMs);
    }
  };
  const voiceReplaced = (channelId: string | null, lostAt: number | null = null) => {
    if (stopped || isDestroyed()) return;
    const now = performance.now();
    newGatewaySessionAt = now;
    newGatewaySessionSince = Date.now();
    if (presence && !presence.isCurrent()) presence.place.outlivedSession();
    if (channelId === null) {
      dropOut();
      return;
    }
    const wasUnsure = presence?.unsureLeft === true;
    presence?.isThere();
    // Only a voice connection to the same channel that never dropped leaves
    // nothing to check or to say. One that dropped with the gateway and came
    // back before it did not know yet that something may have been missed.
    const dropped =
      wasUnsure ||
      outageSince !== null ||
      (backAt !== null && backAt >= (lostAt ?? now) - NEW_GATEWAY_SESSION_LEAD_MS);
    const moved = channelId !== connection.joinConfig.channelId;
    if (dropped || moved) {
      mayHaveMissed();
    }
    // The connection is for the channel it was in before.
    if (moved) drop();
    else void confirm();
    void renewVoiceState();
  };
  const onDestroyed = () => giveUp(CLOSED_REASON);
  const presence = presences.get(connection);
  const onRemoved = () => giveUp(presence?.guessed && !joined ? NO_ANSWER_REASON : REMOVED_REASON);
  // Nobody is recorded until it is known whether someone removed the bot. The
  // voice state that says so has everyone looked at again.
  const onUnsureLeft = () => {
    if (!stopped) onUnconfirmed();
  };
  // That it records again may have had to wait for this.
  const onThere = () => void sayBack();
  const notReadyStatuses = [
    VoiceConnectionStatus.Disconnected,
    VoiceConnectionStatus.Signalling,
    VoiceConnectionStatus.Connecting,
  ] as const;

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const status of notReadyStatuses) connection.off(status, onNotReady);
    connection.off(VoiceConnectionStatus.Ready, onReady);
    connection.off(VoiceConnectionStatus.Destroyed, onDestroyed);
    if (presence?.onRemoved === onRemoved) {
      presence.onRemoved = null;
      presence.onSessionExpired = null;
      presence.onUnsureLeft = null;
      presence.onThere = null;
    }
    if (supervisors.get(connection) === stop) supervisors.delete(connection);
  }

  supervisors.set(connection, stop);
  if (presence) {
    presence.onRemoved = onRemoved;
    presence.onSessionExpired = dropOut;
    presence.onUnsureLeft = onUnsureLeft;
    presence.onThere = onThere;
    presence.gatewayUp = gatewayUp;
    presence.joining = !joined;
  }
  for (const status of notReadyStatuses) connection.on(status, onNotReady);
  connection.on(VoiceConnectionStatus.Ready, onReady);
  connection.on(VoiceConnectionStatus.Destroyed, onDestroyed);

  // The connection may still be joining, or joinVoiceChannel may have handed
  // back one that is already down. Checked after the caller has the stop
  // function, so onLost can use it.
  queueMicrotask(() => {
    if (stopped) return;
    if (isDestroyed()) onDestroyed();
    else if (presence?.removed) onRemoved();
    else if (connection.state.status !== VoiceConnectionStatus.Ready) onNotReady();
    else if (!joined) void confirm();
  });

  const unsureForGood = () => giveUp(restarting ? NOT_RESUMED_REASON : CLOSED_REASON);

  const awaySince = () =>
    away ? new Date(outageSince ?? newGatewaySessionSince ?? Date.now()) : null;

  return {
    stop,
    mayRecord,
    awaySince,
    voiceReplaced,
    isRecording,
    reconnect,
    guildGone: () => giveUp(REMOVED_REASON),
    unsureForGood,
    awaitPeople,
    mustCheck: () => unconfirmed,
    moveTo: (channelId) => {
      if (!stopped && !isDestroyed()) rejoin(channelId);
    },
  };
}
