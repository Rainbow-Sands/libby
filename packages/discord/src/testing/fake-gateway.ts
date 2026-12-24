// A Discord gateway and REST API on localhost, for tests that need the real
// discord.js client: what it does when a gateway connection drops, resumes or
// starts a new session decides what the bot can know about its voice channel.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, GatewayIntentBits } from "discord.js";
import { WebSocketServer, type WebSocket } from "ws";

export const BOT = "100000000000000001";
export const GUILD = "200000000000000001";
export const VOICE = "300000000000000001";
export const OTHER_VOICE = "300000000000000003";
export const TEXT = "300000000000000002";
export const ALICE = "400000000000000001";
export const MALLORY = "400000000000000002";
export const CAROL = "400000000000000003";
const VIEW_AND_CONNECT = String((1n << 10n) | (1n << 20n));

export class FakeGateway {
  // Whether the bot is still in the server, and may see and join the channel.
  member = true;
  permissions = VIEW_AND_CONNECT;
  // Who is in which voice channel: user id to the channel and gateway session.
  voice = new Map<string, { channelId: string; sessionId: string }>();
  // Every voice channel the bot asked for, null to leave.
  joins: (string | null)[] = [];
  // Messages posted to a channel, as they read after any edits.
  posts: string[] = [];
  // The channel of each of them.
  postedIn: string[] = [];
  // Channels that refuse messages.
  closedTo = new Set<string>();
  // How many of the next messages Discord fails to take.
  failPosts = 0;
  // How many of the next messages it takes without the bot hearing of it.
  loseAnswers = 0;
  // Which message each nonce belongs to.
  #nonces = new Map<string, number>();
  identified = 0;
  // Whether Discord answers a request to join voice.
  answerJoins = true;
  // Whether a dropped session can be resumed.
  resumable = true;
  // Whether Discord answers a request to resume, or only the heartbeats.
  answerResumes = true;
  resumes = 0;
  // Whether new connections are refused, as while the network is down.
  down = false;
  #sessionId = "";
  #sequence = 0;
  #missed: unknown[] = [];
  #socket: WebSocket | null = null;
  #http: Server;
  #ws: WebSocketServer;
  // The only one let in. A client destroyed while it waits to reconnect goes on trying
  // for good, at a port that a later gateway may get, and would take its events.
  #client: Client | null = null;

  constructor() {
    this.#http = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        response.setHeader("content-type", "application/json");
        const { status, json } = this.#answer(request.method!, request.url!, body);
        response.statusCode = status;
        response.end(JSON.stringify(json));
      });
    });
    this.#ws = new WebSocketServer({ noServer: true });
    this.#http.on("upgrade", (request, socket, head) => {
      if (this.down || !request.url!.startsWith(`/${this.#client?.token}/`)) {
        return void socket.destroy();
      }
      this.#ws.handleUpgrade(request, socket, head, (ws) => this.#serve(ws));
    });
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get #port(): number {
    return (this.#http.address() as AddressInfo).port;
  }

  // Of the client there is now.
  get #url(): string {
    return `ws://127.0.0.1:${this.#port}/${this.#client?.token}/`;
  }

  // Again for the client of a process that takes over.
  async connect(): Promise<Client<true>> {
    if (!this.#http.listening) {
      await new Promise<void>((resolve) => this.#http.listen(0, "127.0.0.1", resolve));
    }
    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
      rest: { api: `http://127.0.0.1:${this.#port}/api`, retries: 0 },
      // The real one spaces new sessions 5 seconds apart.
      ws: { buildIdentifyThrottler: async () => ({ waitForIdentify: async () => {} }) },
    });
    this.#client = client;
    const ready = new Promise((resolve) => client.once("clientReady", resolve));
    await client.login(`fake.token.${randomUUID()}`);
    await ready;
    return client as Client<true>;
  }

  async close(): Promise<void> {
    await this.#client?.destroy();
    this.#socket?.terminate();
    this.#http.closeAllConnections();
    await new Promise((resolve) => this.#http.close(resolve));
  }

  // Drops the connection. Events sent until the bot is back are only replayed
  // to a session that resumes. Without `resume`, Discord says at once that the
  // session is over; `resumable` is false when it says so only on resuming.
  drop(resume = true): void {
    if (resume) this.#socket?.terminate();
    else this.#socket?.close(4007);
    this.#socket = null;
  }

  // Closes the connection with a code of Discord's.
  refuse(code: number): void {
    this.#socket?.close(code);
    this.#socket = null;
  }

  dispatch(t: string, d: unknown): void {
    const event = { op: 0, t, d, s: ++this.#sequence };
    if (this.#socket) this.#socket.send(JSON.stringify(event));
    else this.#missed.push(event);
  }

  // Someone, or the bot itself, moves to a channel or leaves voice (null).
  move(userId: string, channelId: string | null, sessionId = `session-of-${userId}`): void {
    if (channelId) this.voice.set(userId, { channelId, sessionId });
    else this.voice.delete(userId);
    this.dispatch("VOICE_STATE_UPDATE", this.#voiceState(userId, channelId, sessionId));
  }

  #voiceState(userId: string, channelId: string | null, sessionId: string) {
    return {
      guild_id: GUILD,
      channel_id: channelId,
      user_id: userId,
      session_id: sessionId,
      member: this.#member(userId),
      deaf: false,
      mute: false,
      self_deaf: false,
      self_mute: false,
      self_video: false,
      suppress: false,
      request_to_speak_timestamp: null,
    };
  }

  #member(id: string) {
    return {
      user: { id, username: `user-${id}`, discriminator: "0", avatar: null, bot: id === BOT },
      roles: [],
      joined_at: "2026-01-01T00:00:00.000Z",
      deaf: false,
      mute: false,
      flags: 0,
    };
  }

  #guild() {
    const channel = { guild_id: GUILD, permission_overwrites: [], position: 0, parent_id: null };
    return {
      id: GUILD,
      name: "The Table",
      owner_id: ALICE,
      unavailable: false,
      roles: [{ id: GUILD, name: "@everyone", permissions: this.permissions, position: 0 }],
      emojis: [],
      features: [],
      channels: [
        { ...channel, id: VOICE, type: 2, name: "Tavern", bitrate: 64000, user_limit: 0 },
        { ...channel, id: OTHER_VOICE, type: 2, name: "Cellar", bitrate: 64000, user_limit: 0 },
        { ...channel, id: TEXT, type: 0, name: "game" },
      ],
      threads: [],
      presences: [],
      members: [...new Set([BOT, ...this.voice.keys()])].map((id) => this.#member(id)),
      voice_states: [...this.voice].map(([id, at]) => ({
        ...this.#voiceState(id, at.channelId, at.sessionId),
        guild_id: undefined,
        member: undefined,
      })),
    };
  }

  #serve(ws: WebSocket): void {
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
    ws.on("message", (data) => {
      const { op, d } = JSON.parse(String(data));
      if (op === 1) ws.send(JSON.stringify({ op: 11 }));
      if (op === 2) this.#identify(ws);
      if (op === 6) {
        // "Invalid session, not resumable": the client identifies again.
        if (!this.resumable) return void ws.send(JSON.stringify({ op: 9, d: false }));
        this.resumes++;
        this.#socket = ws;
        if (!this.answerResumes) return;
        for (const event of this.#missed.splice(0)) ws.send(JSON.stringify(event));
        this.dispatch("RESUMED", {});
      }
      if (op === 4) {
        this.joins.push(d.channel_id);
        if (this.answerJoins) this.move(BOT, d.channel_id, this.#sessionId);
      }
    });
  }

  #identify(ws: WebSocket): void {
    this.#socket = ws;
    this.#missed = [];
    this.#sequence = 0;
    this.#sessionId = `gateway-session-${++this.identified}`;
    this.dispatch("READY", {
      v: 10,
      user: this.#member(BOT).user,
      session_id: this.#sessionId,
      resume_gateway_url: this.#url,
      application: { id: BOT, flags: 0 },
      guilds: this.member ? [{ id: GUILD, unavailable: true }] : [],
    });
    if (this.member) this.dispatch("GUILD_CREATE", this.#guild());
  }

  // A slash command. Discord takes no answer to one it sends again later.
  command(name: string, userId: string): void {
    this.dispatch("INTERACTION_CREATE", {
      id: "500000000000000001",
      application_id: BOT,
      type: 2,
      token: "interaction-token",
      version: 1,
      guild_id: GUILD,
      channel_id: TEXT,
      channel: { id: TEXT, type: 0, guild_id: GUILD },
      member: { ...this.#member(userId), permissions: "0" },
      data: { id: "600000000000000001", name, type: 1 },
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 1,
    });
  }

  #answer(method: string, url: string, body: string): { status: number; json: unknown } {
    if (url.includes("/interactions/")) {
      return { status: 404, json: { code: 10062, message: "Unknown interaction" } };
    }
    if (method === "POST" && url.endsWith("/messages") && this.failPosts > 0) {
      this.failPosts--;
      return { status: 500, json: {} };
    }
    const [, channelId] = /\/channels\/(\d+)\/messages$/.exec(url) ?? [];
    if (method === "POST" && channelId && this.closedTo.has(channelId)) {
      return { status: 403, json: { code: 50001, message: "Missing Access" } };
    }
    const json = this.#ok(method, url, body);
    if (method === "POST" && url.endsWith("/messages") && this.loseAnswers > 0) {
      this.loseAnswers--;
      return { status: 500, json: {} };
    }
    return { status: 200, json };
  }

  #message(id: number) {
    const author = this.#member(BOT).user;
    return { id: String(id), channel_id: TEXT, content: this.posts[id - 1], author };
  }

  #ok(method: string, url: string, body: string): unknown {
    if (url.includes("/gateway/bot")) {
      return {
        url: this.#url,
        shards: 1,
        session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 },
      };
    }
    if (method === "POST" && url.endsWith("/messages")) {
      const { content, nonce, enforce_nonce: once } = JSON.parse(body);
      // One it has already is answered as it was, and not posted again.
      const known = once ? this.#nonces.get(nonce) : undefined;
      const id = known ?? this.posts.push(content);
      this.postedIn[id - 1] = /\/channels\/(\d+)\//.exec(url)![1]!;
      this.#nonces.set(nonce, id);
      return this.#message(id);
    }
    const edited = method === "PATCH" && /\/messages\/(\d+)$/.exec(url);
    if (edited) {
      const id = Number(edited[1]);
      this.posts[id - 1] = JSON.parse(body).content;
      return this.#message(id);
    }
    return {};
  }
}
