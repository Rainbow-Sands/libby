// Parses ADMIN_DISCORD_IDS: a comma-separated list of Discord user IDs whose
// web sign-in marks them as admins. Blank or unset means nobody. The error
// gives a bad entry's position, not its text, which could be a pasted secret.
export function parseAdminDiscordIds(value: string | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const [index, part] of (value ?? "").split(",").entries()) {
    const id = part.trim();
    if (!id) continue;
    if (!/^\d{17,20}$/.test(id)) {
      throw new Error(
        `ADMIN_DISCORD_IDS: entry ${index + 1} is not a Discord user ID (17 to 20 digits, separated by commas)`,
      );
    }
    ids.add(id);
  }
  return ids;
}
