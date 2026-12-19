import { createHash } from "node:crypto";
import type { AiProviderKind } from "@rainbot/db";

// Passing connection tests from the provider form, kept on the server so that
// saving can record the result without trusting anything the browser sends.
// Each one is keyed to the admin, the provider being edited and the exact
// connection details, API key included, so a save only counts a test of the
// details it is saving. Held in memory: after a restart, or on another web
// process, a save just leaves the provider "Not tested" until the next test.

export interface ProviderConnection {
  kind: AiProviderKind;
  baseUrl: string | null;
  apiKey: string | null;
}

export interface PassedTest {
  checkedAt: Date;
  models: string[];
}

const KEEP_FOR_MS = 30 * 60 * 1000;
const MAX_KEPT = 200;
const passed = new Map<string, PassedTest>();

function testKey(scope: string, connection: ProviderConnection): string {
  return createHash("sha256")
    .update(JSON.stringify([scope, connection.kind, connection.baseUrl, connection.apiKey]))
    .digest("hex");
}

function forgetStale(now: number): void {
  for (const [key, test] of passed) {
    if (now - test.checkedAt.getTime() > KEEP_FOR_MS) passed.delete(key);
  }
}

// `scope` names who tested what, such as "<admin id>:<provider id or new>".
export function rememberPassedTest(
  scope: string,
  connection: ProviderConnection,
  test: PassedTest,
  now = Date.now(),
): void {
  forgetStale(now);
  const key = testKey(scope, connection);
  passed.delete(key);
  passed.set(key, test);
  // Oldest first, so this drops the longest-held tests.
  for (const oldest of passed.keys()) {
    if (passed.size <= MAX_KEPT) break;
    passed.delete(oldest);
  }
}

// The passing test of exactly these details, if there is one. It is used up.
export function takePassedTest(
  scope: string,
  connection: ProviderConnection,
  now = Date.now(),
): PassedTest | null {
  forgetStale(now);
  const key = testKey(scope, connection);
  const test = passed.get(key) ?? null;
  passed.delete(key);
  return test;
}
