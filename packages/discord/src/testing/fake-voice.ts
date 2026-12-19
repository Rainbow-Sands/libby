// Test doubles for the voice side of a recording session: the voice
// connection and its receiver, the ffmpeg clip encoder, and the Opus decoder.
// They behave like the real ones as far as session.ts can tell, without
// Discord, ffmpeg or the native Opus library.
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { Readable, Transform, Writable, type TransformCallback } from "node:stream";
import { VoiceConnectionStatus } from "@discordjs/voice";

export interface FakeSubscription {
  stream: Readable;
  options: unknown;
}

// The receiver of a voice connection. Like the real one, it emits "start" on
// a user's first packet before that packet reaches subscribers, keeps one
// subscription per user, and drops it when its stream closes.
export class FakeVoiceReceiver {
  readonly speaking = new EventEmitter();
  readonly subscriptions = new Map<string, FakeSubscription>();
  // Every subscription ever made, oldest first.
  readonly history: FakeSubscription[] = [];

  subscribe(userId: string, options?: unknown): Readable {
    const existing = this.subscriptions.get(userId);
    if (existing) return existing.stream;
    const stream = new Readable({ objectMode: true, read() {} });
    const subscription = { stream, options };
    stream.once("close", () => {
      if (this.subscriptions.get(userId) === subscription) this.subscriptions.delete(userId);
    });
    this.subscriptions.set(userId, subscription);
    this.history.push(subscription);
    return stream;
  }

  // Delivers packets from a user. Whether anyone records them is up to the
  // "start" listeners, as with Discord.
  speak(userId: string, ...packets: Buffer[]): void {
    if (!this.subscriptions.has(userId)) this.speaking.emit("start", userId);
    const stream = this.subscriptions.get(userId)?.stream;
    for (const packet of packets) stream?.push(packet);
  }

  // Ends the user's stream the way the AfterSilence end behavior does.
  fallSilent(userId: string): void {
    this.subscriptions.get(userId)?.stream.push(null);
  }

  // Fails the user's stream, as a receiver-level error does.
  fail(userId: string, error = new Error("receive failed")): void {
    this.subscriptions.get(userId)?.stream.destroy(error);
  }
}

// A voice connection that is Ready until destroyed. Destroying it twice
// throws, as @discordjs/voice does.
export class FakeVoiceConnection {
  readonly receiver = new FakeVoiceReceiver();
  state: { status: VoiceConnectionStatus } = { status: VoiceConnectionStatus.Ready };
  destroyCount = 0;
  onDestroy: () => void = () => {};

  destroy(): void {
    if (this.state.status === VoiceConnectionStatus.Destroyed) {
      throw new Error("Cannot destroy VoiceConnection - it has already been destroyed");
    }
    this.destroyCount++;
    this.state = { status: VoiceConnectionStatus.Destroyed };
    this.onDestroy();
  }
}

// What the encoder does once its input ends: exit cleanly, exit with an
// error, or never exit (a stuck ffmpeg).
export type EncoderOutcome = "exit" | "fail" | "hang";

// Stands in for the ffmpeg child process from spawnClipEncoder. Everything
// written to stdin is kept in `input`; when stdin ends the encoder writes it
// to the output path and exits according to `outcome`.
export class FakeClipEncoder extends EventEmitter {
  readonly input: Buffer[] = [];
  outcome: EncoderOutcome = "exit";
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  inputEnded = false;
  readonly stdin: Writable;
  onInputEnd: () => void = () => {};

  constructor(readonly outputPath: string) {
    super();
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        this.input.push(Buffer.from(chunk));
        callback();
      },
    });
    this.stdin.on("finish", () => {
      this.inputEnded = true;
      this.onInputEnd();
      if (this.outcome === "hang") return;
      writeFileSync(this.outputPath, Buffer.concat(this.input));
      this.exit(this.outcome === "exit" ? 0 : 1, null);
    });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.exit(null, signal);
    return true;
  }

  private exit(code: number | null, signal: NodeJS.Signals | null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    process.nextTick(() => this.emit("close", code, signal));
  }
}

// A packet the fake decoder can't parse, like a malformed Opus packet.
export const CORRUPT_PACKET = Buffer.from("corrupt");

// Stands in for prism.opus.Decoder: passes each packet through unchanged as
// its "PCM", and fails on CORRUPT_PACKET the way a real decoder does, which
// destroys it.
export class FakeOpusDecoder extends Transform {
  static created = 0;

  constructor(_options?: unknown) {
    super();
    FakeOpusDecoder.created++;
  }

  override _transform(packet: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    if (packet.equals(CORRUPT_PACKET)) {
      callback(new Error("Decode error: corrupted stream"));
      return;
    }
    callback(null, packet);
  }
}

// Lets streams, process.nextTick and promise callbacks run. setImmediate is
// left real under the fake timers these tests use.
export async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}
