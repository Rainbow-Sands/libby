// Parses ADMIN_DISCORD_IDS: a comma-separated list of Discord user IDs whose
// web sign-in marks them as admins. Blank or unset means nobody.
export function parseAdminDiscordIds(value: string | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const part of (value ?? "").split(",")) {
    const id = part.trim();
    if (!id) continue;
    if (!/^\d{17,20}$/.test(id)) {
      throw new Error(`ADMIN_DISCORD_IDS: "${id}" is not a Discord user ID`);
    }
    ids.add(id);
  }
  return ids;
}
