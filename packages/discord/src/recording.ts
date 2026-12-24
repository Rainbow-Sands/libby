import type { RememberedControl } from "./commands/recording-control.ts";
import type { StartEnd } from "./start-attempt.ts";
import type { StopOutcome } from "./stop-outcome.ts";

export interface RecordingSession {
  sessionId: string;
  // The campaign being recorded, whose setting decides who may stop it.
  campaignId: string;
  // Clips begun since this process joined.
  segmentCount: number;
  // Whether Libby has been in voice for it. Until then nothing is recorded and
  // nobody was told that she records.
  inVoice: boolean;
  // Settles once she is, with null, or with why she never was.
  joined: Promise<StartEnd | null>;
  // When recording began; a session resumed after a restart keeps its original start.
  startedAt: Date;
  // The voice channel Libby is in, or goes back to.
  voiceChannelId: () => string;
  // Whether everyone from the session has left and Libby waits for them, though
  // others may be there. False while that isn't certain.
  isWaiting: () => boolean;
  // Someone who may start this campaign asks for it while she waits: they count
  // as one of the session's people, and she comes to the channel they are in
  // (null when Discord shows them in none).
  carryOn: (userId: string, channelId: string | null) => Promise<CarriedOn>;
  // Ends the session for another recording, if she still waits. Asks `check`
  // right before that, which throws when the other one isn't wanted any more.
  // Resolves once she has left voice, or with false when she doesn't wait.
  makeWay: (check: () => void) => Promise<boolean>;
  // Who may stop it, for when the database can't be asked.
  control: RememberedControl;
  // How long the session has gone on, up to when it last recorded.
  lastedMs: () => number;
  // Whether everyone is being told that it stopped, because of someone's earlier
  // request (postStopped). A /stop that comes in then doesn't tell them again.
  stopTold: () => boolean;
  // Ends the session and says what became of it. Rejects when it could not be
  // closed in the database.
  end: () => Promise<StopOutcome>;
  // Settles once the bot has left voice, well before end() when storage is slow.
  leftVoice: Promise<void>;
  // Settles once the session is closed in the database, however many tries of
  // end() that took.
  closed: Promise<StopOutcome>;
  // Settles after closed, once uploads that were still going then have ended,
  // with what became of the session after all. Null when nothing was going.
  settled: Promise<StopOutcome | null>;
  // Stops recording for a process shutdown without ending the session: the
  // active clips are finalized and uploaded, and the session stays open so
  // startup recovery resumes it.
  suspend: () => Promise<void>;
  // Posts in the channel /start was run in, or where Libby may post instead.
  // Works after the session ended too. Resolves to a function that deletes the
  // message again, if it was posted.
  post: (message: string) => Promise<(() => Promise<unknown>) | undefined>;
  // Posts from now on in this channel, when the one /start was run in refuses
  // messages.
  postTo: (channelId: string) => void;
}

export type CarriedOn =
  // She records again. `tell` are the channels where something else was said.
  | { outcome: "recording"; tell: string[]; othersTold: boolean }
  // Not yet. "later": voice doesn't connect, and she keeps trying. "unseen":
  // Discord doesn't show them in voice. "refused": she can't join their channel.
  // "ended": the session has ended meanwhile.
  | { outcome: "later" | "unseen" | "refused" | "ended" };

// One session per guild, multiple guilds per process.
const activeSessions = new Map<string, RecordingSession>();

export function getActiveSessions(): RecordingSession[] {
  return [...activeSessions.values()];
}

export function getActiveSession(guildId: string): RecordingSession | null {
  return activeSessions.get(guildId) ?? null;
}

export function setActiveSession(guildId: string, session: RecordingSession | null): void {
  if (session === null) {
    if (activeSessions.delete(guildId)) leftVoiceAt.set(guildId, performance.now());
  } else {
    activeSessions.set(guildId, session);
    recordedHere.add(session.sessionId);
  }
}

// Every session this process has recorded, also one it resumed, or beat for.
const recordedHere = new Set<string>();

// Recovery beats for a session before Libby is back in voice. No other process
// must be thought to record it for that.
export function noteBeatHere(sessionId: string): void {
  recordedHere.add(sessionId);
}

export function wasRecordedHere(sessionId: string): boolean {
  return recordedHere.has(sessionId) || startedHere.has(sessionId);
}

// Discord's word that Libby left voice comes a little after she did so herself.
const LEAVE_ECHO_MS = 10_000;
const leftVoiceAt = new Map<string, number>();

// Whether Discord may only now be saying that Libby left when a recording of this
// process ended, which nobody else did.
export function justLeftVoice(guildId: string): boolean {
  return performance.now() - (leftVoiceAt.get(guildId) ?? -Infinity) < LEAVE_ECHO_MS;
}

// The sessions /start began in this process, from before their row is written.
const startedHere = new Set<string>();

export function noteStartedHere(sessionId: string): void {
  startedHere.add(sessionId);
}

export function wasStartedHere(sessionId: string): boolean {
  return startedHere.has(sessionId);
}

// Sessions this process knows to be closed in the database, whose directories
// may still be there.
export const closedSessions = new Set<string>();

// Sessions that a new recording in their server took over from. Libby must not
// go back into voice for them: they are only saved.
// "starting" until the database has it as closing: should that fail, there is no
// new recording, and Libby may still go back to the old one.
const takenOver = new Map<string, "starting" | "done">();

export function setTakenOver(sessionId: string, state: "starting" | "done" | null): void {
  if (state) takenOver.set(sessionId, state);
  else takenOver.delete(sessionId);
}

export function getTakenOver(sessionId: string): "starting" | "done" | null {
  return takenOver.get(sessionId) ?? null;
}

// Those whose new recording really began, so that people know that Libby records.
const replaced = new Set<string>();

export function noteReplaced(sessionId: string): void {
  replaced.add(sessionId);
}

export function wasReplaced(sessionId: string): boolean {
  return replaced.has(sessionId);
}

// Sessions being ended right now, for a process shutdown to wait for: they
// leave voice, and the list above, long before they are saved and closed.
const endings = new Set<Promise<unknown>>();

export function trackEnding(ending: Promise<unknown>): void {
  endings.add(ending);
  const forget = () => endings.delete(ending);
  ending.then(forget, forget);
}

export function getEndings(): Promise<unknown>[] {
  return [...endings];
}

// Sessions that left voice but are not closed in the database, by guild. Each
// is called to save and close one, never to record: by /stop, and every few
// minutes by unsaved-clips.ts. A session's own shutdown removes itself once it
// is closed.
//
// Says what became of the session. "nothing-open" when there was none, and
// "unlisted" when that couldn't be told yet (closeGuildLater). It rejects when
// a session is still open.
export type ShutdownResult =
  | { outcome: StopOutcome; sessionId: string }
  | { outcome: "nothing-open" | "unlisted" };
export interface FinishShutdown {
  // stopAsked: someone is asking for it, rather than Libby trying again herself.
  (stopAsked?: boolean): Promise<ShutdownResult>;
  // Whether there is a session to close isn't known until it is called.
  unsure?: boolean;
  // It closes a session whose /start failed, so nothing was recorded.
  failedStart?: boolean;
  // Of a session's own shutdown.
  sessionId?: string;
}
const unfinishedShutdowns = new Map<string, Set<FinishShutdown>>();

// The one /stop is about: a recording that has to be saved comes first, and of
// several this process recorded, the latest.
export function getUnfinishedShutdown(guildId: string): FinishShutdown | null {
  const shutdowns = getUnfinishedShutdowns(guildId);
  return (
    shutdowns.findLast((finish) => finish.sessionId !== undefined) ??
    shutdowns.find((finish) => !finish.unsure) ??
    shutdowns[0] ??
    null
  );
}

// Of one guild, or of all.
export function getUnfinishedShutdowns(guildId?: string): FinishShutdown[] {
  if (guildId !== undefined) return [...(unfinishedShutdowns.get(guildId) ?? [])];
  return [...unfinishedShutdowns.values()].flatMap((shutdowns) => [...shutdowns]);
}

export function addUnfinishedShutdown(guildId: string, finish: FinishShutdown): void {
  const shutdowns = unfinishedShutdowns.get(guildId) ?? new Set();
  unfinishedShutdowns.set(guildId, shutdowns.add(finish));
}

export function removeUnfinishedShutdown(guildId: string, finish: FinishShutdown): void {
  const shutdowns = unfinishedShutdowns.get(guildId);
  shutdowns?.delete(finish);
  if (shutdowns?.size === 0) unfinishedShutdowns.delete(guildId);
}
