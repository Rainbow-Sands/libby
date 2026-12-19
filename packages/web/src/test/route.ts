// Helpers for calling real SvelteKit handlers (+server.ts, +page.server.ts)
// in unit tests, without a running server.
import { isActionFailure, isHttpError, isRedirect } from "@sveltejs/kit";

export type Outcome =
  | { kind: "ok"; value: unknown }
  | { kind: "error"; status: number; message: string }
  | { kind: "redirect"; status: number; location: string }
  | { kind: "fail"; status: number; data: unknown };

// What a handler did: returned, failed an action, threw error() or redirect().
export async function outcome(run: () => unknown): Promise<Outcome> {
  try {
    const value = await run();
    if (isActionFailure(value)) return { kind: "fail", status: value.status, data: value.data };
    return { kind: "ok", value };
  } catch (err) {
    if (isRedirect(err)) return { kind: "redirect", status: err.status, location: err.location };
    if (isHttpError(err)) return { kind: "error", status: err.status, message: err.body.message };
    throw err;
  }
}

export interface CookieWrite {
  name: string;
  value: string | null;
  options: Record<string, unknown>;
}

// An in-memory stand-in for SvelteKit's `cookies`, recording every write.
export function fakeCookies(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const writes: CookieWrite[] = [];
  return {
    writes,
    jar,
    get: (name: string) => jar.get(name),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string, options: Record<string, unknown>) => {
      jar.set(name, value);
      writes.push({ name, value, options });
    },
    delete: (name: string, options: Record<string, unknown>) => {
      jar.delete(name);
      writes.push({ name, value: null, options });
    },
    serialize: () => "",
  };
}

// A form submission, as an action receives it.
export function formRequest(
  fields: Record<string, string | string[]> = {},
  url = "http://localhost/",
): Request {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of [value].flat()) body.append(name, item);
  }
  return new Request(url, { method: "POST", body });
}

export function jsonRequest(body: unknown, url = "http://localhost/"): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// Builds a request event for a handler. Only the fields handlers here read
// are filled in; the cast keeps tests free of SvelteKit's full event type.
export function routeEvent<Handler extends (event: never) => unknown>(
  _handler: Handler,
  event: {
    params?: Record<string, string>;
    user?: string | null;
    url?: string;
    request?: Request;
    cookies?: ReturnType<typeof fakeCookies>;
    // The zone hooks.server.ts read from the tz cookie.
    timeZone?: string | null;
    // Collects what the handler passes to setHeaders.
    headers?: Record<string, string>;
  },
): Parameters<Handler>[0] {
  const url = new URL(event.url ?? "http://localhost/");
  return {
    params: event.params ?? {},
    locals: {
      user: event.user ? { id: event.user, username: event.user } : null,
      timeZone: event.timeZone ?? null,
    },
    url,
    request: event.request ?? new Request(url),
    cookies: event.cookies ?? fakeCookies(),
    setHeaders: (headers: Record<string, string>) => Object.assign(event.headers ?? {}, headers),
  } as unknown as Parameters<Handler>[0];
}
