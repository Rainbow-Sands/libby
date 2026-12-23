// How long Libby holds work for a provider that is down or busy, or for the
// storage, before it fails into the admins' view: 7 days unless
// AI_OUTAGE_MAX_HOLD_HOURS says otherwise. The web app says the same limit.
export function maxHoldHours(): number {
  const value = process.env.AI_OUTAGE_MAX_HOLD_HOURS;
  if (!value) return 7 * 24;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new Error("AI_OUTAGE_MAX_HOLD_HOURS must be a positive number");
  }
  return hours;
}

// "7 days", "1 day", "12 hours".
export function maxHoldText(): string {
  const hours = maxHoldHours();
  const [count, unit] = hours % 24 === 0 ? [hours / 24, "day"] : [hours, "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
