import type { Client, Guild } from "discord.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginRecovery, endRecovery, keepTrying, tryRecoveryNow } from "./pending-recovery.ts";

const GUILD = "guild-1";

beforeEach(() => {
  vi.useFakeTimers();
  const client = { user: null, readyTimestamp: Date.now(), on: () => {}, off: () => {} };
  beginRecovery(client as unknown as Client<true>, [{ id: GUILD } as Guild]);
});
afterEach(() => {
  endRecovery(GUILD);
  vi.useRealTimers();
});

it.each([
  ["back", -3_600_000],
  ["forward", 3_600_000],
])("tries again as soon, after an extra try, with the clock set %s", async (_way, ms) => {
  const attempt = vi.fn(async () => false);
  const giveUp = vi.fn();
  void keepTrying(GUILD, [30_000], attempt, giveUp);
  await vi.advanceTimersByTimeAsync(10_000);
  vi.setSystemTime(Date.now() + ms);
  void tryRecoveryNow(GUILD);
  await vi.advanceTimersByTimeAsync(19_999);
  expect(attempt).toHaveBeenCalledTimes(1);
  expect(giveUp).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(attempt).toHaveBeenCalledTimes(2);
  expect(giveUp).toHaveBeenCalledOnce();
});
