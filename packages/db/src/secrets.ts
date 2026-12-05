import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

// Provider API keys are stored encrypted with AES-256-GCM. The key comes from
// SECRETS_KEY, which the web app (writes) and the worker (reads) share. Any
// long random string works; `openssl rand -base64 32` is a good choice.
// Changing SECRETS_KEY makes saved keys unreadable, so they must be entered
// again on the admin page.

const VERSION = "v1";
const MIN_SECRET_LENGTH = 16;

let cachedKey: { secret: string; key: Buffer } | null = null;

// Read lazily so importing @rainbot/db never needs the variable (vite build,
// the migration image, the Discord bot).
function encryptionKey(): Buffer {
  const secret = process.env.SECRETS_KEY?.trim();
  if (!secret) throw new Error("Missing required environment variable: SECRETS_KEY");
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`SECRETS_KEY must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (cachedKey?.secret !== secret) {
    const key = Buffer.from(hkdfSync("sha256", secret, "libby", "ai-provider-api-keys", 32));
    cachedKey = { secret, key };
  }
  return cachedKey.key;
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv, tag, ciphertext].map((part) => part.toString("base64url")).join(":");
}

export function decryptSecret(encoded: string): string {
  const [version, iv, tag, ciphertext] = encoded.split(":");
  if (version !== VERSION || !iv || !tag || ciphertext === undefined) {
    throw new Error("Stored secret has an unknown format");
  }
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  try {
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error(
      "A saved API key could not be decrypted. SECRETS_KEY may have changed; enter the key again on the admin page.",
    );
  }
}

// The last characters of a key, for recognising it without revealing it.
export function secretHint(plaintext: string): string | null {
  const trimmed = plaintext.trim();
  return trimmed.length >= 12 ? trimmed.slice(-4) : null;
}
