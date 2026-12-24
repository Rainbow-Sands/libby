import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "discord.js";
import { afterEach, expect, it } from "vitest";
import { ALICE, FakeGateway, GUILD, VOICE } from "./fake-gateway.ts";

const gateway = new FakeGateway();
afterEach(() => gateway.close());

it("sends its events to the last client, though one before it still tries to reconnect", async () => {
  const first: Client = await gateway.connect();
  gateway.down = true;
  const lost = new Promise((resolve) => first.once("shardReconnecting", resolve));
  gateway.drop();
  await lost;
  await sleep(50);
  // Waits half a second before it tries again, which this doesn't stop.
  await first.destroy();
  gateway.down = false;
  const second = await gateway.connect();
  await sleep(700);
  expect(gateway.identified).toBe(2);
  expect(gateway.resumes).toBe(0);
  gateway.move(ALICE, VOICE);
  await sleep(100);
  expect(second.guilds.cache.get(GUILD)!.voiceStates.cache.get(ALICE)?.channelId).toBe(VOICE);
});
