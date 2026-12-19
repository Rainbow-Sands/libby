// The time zone pages write wall-clock times in.
//
// The server doesn't know the reader's zone, so server-rendered HTML uses UTC,
// and so does the hydration pass, which then renders exactly what the server
// sent. Once the app has hydrated in the browser, the root layout calls
// `useReaderTimeZone()` and every time on the page re-renders in the reader's
// own zone; pages rendered later in the browser use it straight away.
// (Formatting with the browser's zone during hydration would also end up
// right, since Svelte rewrites text that differs, but then what hydration
// renders depends on where the reader is instead of matching the server.)
//
// Only the browser ever sets this, so the module-level state never carries
// one request's zone into another on the server.
const zone = $state<{ local: boolean }>({ local: false });

export const SERVER_TIME_ZONE = "UTC";

// The zone to pass to `formatDate`: "UTC" until hydration ends, then
// undefined, which Intl reads as the browser's own zone.
export function readerTimeZone(): string | undefined {
  return zone.local ? undefined : SERVER_TIME_ZONE;
}

// Called once, from the root layout's onMount.
export function useReaderTimeZone(): void {
  zone.local = true;
}
