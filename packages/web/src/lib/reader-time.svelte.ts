// The time zone pages write wall-clock times in.
//
// The browser keeps the reader's zone in a `tz` cookie, so the server knows it
// from the second visit on: `hooks.server.ts` validates the cookie, the root
// layout's data carries it, and the root layout calls `setReaderTimeZone`
// with it before anything renders. Server-rendered HTML then uses that zone,
// and so does the hydration pass, which renders exactly what the server sent.
// Without the cookie (a first visit, or cookies off) both use UTC, and once
// the app has hydrated the root layout calls `useReaderTimeZone()`, which
// switches every time on the page to the browser's own zone and saves it in
// the cookie for next time.
//
// On the server the zone is per request, so it lives in Svelte context, set
// by the root layout. In the browser there is one reader, so it is module
// state, which nothing on the server ever writes.
import { getContext, setContext } from "svelte";
import { TIME_ZONE_COOKIE } from "$lib/time-zone";

export const SERVER_TIME_ZONE = "UTC";

export interface ReaderTime {
  // The IANA zone to pass to `formatDate`.
  timeZone: string;
  // Whether that is the reader's own zone, rather than UTC standing in for it
  // until the page loads.
  local: boolean;
}

const UTC: ReaderTime = { timeZone: SERVER_TIME_ZONE, local: false };
const KEY = Symbol("reader-time");
const browser = typeof window !== "undefined";
const zone = $state<ReaderTime>({ ...UTC });

// Called by the root layout as it initializes, on the server and before
// hydration, with the zone from the `tz` cookie (null without one).
export function setReaderTimeZone(timeZone: string | null): void {
  const time = timeZone ? { timeZone, local: true } : UTC;
  if (browser) Object.assign(zone, time);
  else setContext(KEY, time);
}

export function readerTime(): ReaderTime {
  if (browser) return zone;
  // Outside a component render (a plain function called on the server) there
  // is no request to ask, so UTC.
  try {
    return getContext<ReaderTime | undefined>(KEY) ?? UTC;
  } catch {
    return UTC;
  }
}

// The zone to pass to `formatDate`.
export function readerTimeZone(): string {
  return readerTime().timeZone;
}

// The browser's own zone, as Intl reports it.
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// Called once, from the root layout's onMount: shows times in the browser's
// zone from now on, and keeps it in the cookie, so the next page the server
// renders is right from the start, even after the reader travels.
export function useReaderTimeZone(): void {
  const timeZone = browserTimeZone();
  Object.assign(zone, { timeZone, local: true });
  const saved = document.cookie
    .split("; ")
    .find((cookie) => cookie.startsWith(`${TIME_ZONE_COOKIE}=`))
    ?.slice(TIME_ZONE_COOKIE.length + 1);
  if (saved !== encodeURIComponent(timeZone)) {
    document.cookie = `${TIME_ZONE_COOKIE}=${encodeURIComponent(timeZone)}; path=/; max-age=31536000; samesite=lax`;
  }
}
