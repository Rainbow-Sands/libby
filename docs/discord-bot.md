# Discord bot

The bot records sessions from a voice channel and answers questions in text
channels. Libby runs without it (sessions can be uploaded in the web app), but
live recording and logging in with Discord need a Discord application of your
own.

## Creating the application

1. In the [Discord developer portal](https://discord.com/developers/applications),
   create an application. Its **Application ID** is `DISCORD_APPLICATION_ID`.
2. Under **Bot**, reset the token and copy it into `DISCORD_TOKEN`.
3. Under **Bot › Privileged Gateway Intents**, switch on **Message Content
   Intent** and save. Without it the bot still records, but doesn't answer
   questions (Ask Libby); restart it after switching it on. Bots in more than 100 servers need Discord's approval
   for it.
4. For logging in to the web app with Discord, under **OAuth2** copy the
   client secret into `DISCORD_CLIENT_SECRET` and add `<ORIGIN>/auth/callback`
   as a redirect (for example `http://localhost:5173/auth/callback`).
5. Set `ADMIN_DISCORD_IDS` to your own Discord user ID (Discord settings ›
   Advanced › Developer Mode, then right-click your name › Copy User ID) so
   your first Discord login is a site admin.

Then run `pnpm --filter @rainbot/discord dev` (it needs ffmpeg). The bot
registers its slash commands when it starts.

## Adding it to a server

A campaign's page in the web app has an **Add Libby to Discord** link. It asks
for these permissions: **View Channel**, **Send Messages**, **Embed Links**,
**Read Message History** (to follow reply chains) and **Connect**. The bot
never speaks in voice, so it doesn't ask for Speak.

## Commands

| Command          | What it does                                                        |
| ---------------- | ------------------------------------------------------------------- |
| `/link-campaign` | Links a campaign you run in the web app to this server              |
| `/start`         | Joins your voice channel and starts recording                       |
| `/stop`          | Stops recording and starts processing                               |
| `/add-player`    | Adds a player and their character to a campaign                     |
| `/remove-player` | Removes a player from a campaign                                    |
| `/reminder`      | Posts session reminders in this channel and sets the schedule       |
| `/skip-recapper` | Skips this session's recapper; whoever recapped least recently goes |

Recording also ends when the voice channel has been empty for
`EMPTY_CHANNEL_GRACE_SECONDS` (default 900, 15 minutes), or when someone
disconnects the bot from it. If everyone leaves before the bot got into the voice
channel, `/start` ends at once. The time it was empty at the end doesn't count as
part of the session. `/stop` and the Stop recording button end it at once, also
while the channel is empty. Until then the bot waits for the session's own people: members
of the campaign, and anyone who was in the channel while it recorded. It doesn't record
others who come meanwhile, and tells them so once in the voice channel's own chat.
While it waits, `/start` for the same campaign carries on with that session, in the
voice channel of whoever uses it. `/start` for another campaign ends and saves the waiting
session, and begins a new one.
If the bot loses its connection instead, it keeps trying to rejoin
for up to six hours; nothing is recorded meanwhile. If it
was away for more than a couple of minutes, or can't tell whether someone
disconnected it meanwhile, it carries on only once someone who was in the
channel during the session is there, and ends the session if only other people
are. Recording also ends if the bot is removed from the server or loses View
Channel or Connect.

If Discord closes the bot's connection for good, because its token was reset or an
intent was switched off, or never answers its request to resume it, the bot writes the cause to its log and exits, for Docker to
restart it. It then goes on with the recording if it can log in again.

## Asking Libby in Discord

Mention the bot (`@Libby who is Oskar?`) or reply to one of its messages, and
it answers like the web app's Ask Libby pane, about the campaign linked to the
server. A reply carries the earlier messages of its reply chain, so follow-ups
work. Her name in plain text, `@everyone`, `@here` and role mentions don't
count, and other bots are ignored. Only campaign members (and admins) get
answers. In Discord she can't apply wiki fixes; she points people to the web
app for those. With several campaigns linked to one server, she answers about
the one whose `/reminder` channel the question is in, or else the only one the
asker belongs to.
