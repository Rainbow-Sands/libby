import { Events, type Client, type VoiceState } from "discord.js";

// Who is in the voice channel, set against who was there during the session:
// someone who was, nobody, or only people who weren't.
export type Company = "known" | "empty" | "strangers";

export interface SessionCompany {
  who: () => Company;
  // Whether this person was there during the session.
  knows: (userId: string) => boolean;
  // Everyone who was there during the session.
  people: () => Iterable<string>;
  // Counts these people as part of the session, whether they are there or not.
  meet: (userIds: Iterable<string>) => void;
  // Counts everyone in the channel now as part of the session.
  admit: () => void;
  // Discord began a new gateway session, and nobody saw who came meanwhile. For
  // this long, being in the channel makes someone part of the session only if
  // somebody from it is there too, as the bot may yet have to check who is.
  // Admitting everyone ends it.
  doubt: (ms: number) => void;
  stop: () => void;
}

export interface SessionCompanyOptions {
  // The voice channel the bot records in, or rejoins.
  channelId: () => string;
  // Whether the bot is in voice and recording. People who arrive while it is
  // away are not part of the session.
  recording: () => boolean;
  // Someone came, went or moved.
  onChange: () => void;
}

/**
 * Remembers every person who was in the recorded channel while the bot was
 * recording, whether or not they spoke, so that a bot back from a long outage
 * can tell this session's people from a later, unrelated gathering.
 */
export function trackSessionCompany(
  client: Client,
  guildId: string,
  { channelId, recording, onChange }: SessionCompanyOptions,
): SessionCompany {
  const known = new Set<string>();
  let doubtUntil = 0;
  let doubtTimer: ReturnType<typeof setTimeout> | undefined;

  const present = (): string[] => {
    const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelId());
    if (!channel?.isVoiceBased()) return [];
    return [...channel.members].filter(([, member]) => !member.user.bot).map(([id]) => id);
  };
  const admit = () => {
    doubtUntil = 0;
    for (const id of present()) known.add(id);
  };
  const who = (): Company => {
    const ids = present();
    if (ids.length === 0) return "empty";
    return ids.some((id) => known.has(id)) ? "known" : "strangers";
  };
  // Admits a newcomer along with those there.
  const meet = () => {
    if (!recording()) return;
    if (Date.now() >= doubtUntil) admit();
    else if (who() === "known") for (const id of present()) known.add(id);
  };

  const onVoiceState = (_old: VoiceState, state: VoiceState) => {
    if (state.guild.id !== guildId) return;
    // Also when the bot itself was moved, to people it hasn't met.
    meet();
    onChange();
  };

  client.on(Events.VoiceStateUpdate, onVoiceState);
  admit();
  return {
    who,
    knows: (userId) => known.has(userId),
    people: () => known,
    meet: (userIds) => {
      for (const id of userIds) known.add(id);
    },
    admit,
    doubt: (ms) => {
      doubtUntil = Date.now() + ms;
      meet();
      // Those who came meanwhile may stay without another voice state from anyone.
      clearTimeout(doubtTimer);
      doubtTimer = setTimeout(() => {
        // The clock may still be a little short of it.
        doubtUntil = 0;
        meet();
      }, ms);
    },
    stop: () => {
      clearTimeout(doubtTimer);
      client.off(Events.VoiceStateUpdate, onVoiceState);
    },
  };
}
