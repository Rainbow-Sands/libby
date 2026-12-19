import { createHash } from "node:crypto";

// Dev sign-in (/auth/dev) lets someone working on Libby locally log in as any
// local user without Discord. It is on only when all three hold:
// - `dev`: SvelteKit's flag, a constant `false` in `vite build` output (the
//   Docker image), so no environment variable can turn it on there;
// - NODE_ENV is exactly "development";
// - LIBBY_DEV_LOGIN is exactly "1".
// Anything else leaves it off, and its route answers 404.
export function devLoginAllowed({
  dev,
  nodeEnv,
  flag,
}: {
  dev: boolean;
  nodeEnv: string | undefined;
  flag: string | undefined;
}): boolean {
  return dev && nodeEnv === "development" && flag === "1";
}

// A stable, Discord-shaped (18-digit) id for a local user, so the same name
// signs in as the same user each time, and the id passes ADMIN_DISCORD_IDS'
// format check.
export function devUserId(username: string): string {
  const digest = createHash("sha256").update(`libby-dev:${username}`).digest();
  const number = digest.readBigUInt64BE(0) % 10n ** 17n;
  return `9${number.toString().padStart(17, "0")}`;
}
