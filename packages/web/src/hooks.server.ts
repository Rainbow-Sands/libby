import { announceAudioLimit, keepLogPrivate, limitIdleTransactions } from "@rainbot/db";
import { warnAboutSharedBucket } from "@rainbot/storage";
import type { Handle, HandleServerError, ServerInit } from "@sveltejs/kit";
import { allowPaddle } from "$lib/server/csp";
import { BILLING_CONFIG } from "$lib/server/env";
import { verifySession } from "$lib/server/session";
import { parseTimeZone, TIME_ZONE_COOKIE } from "$lib/time-zone";

// Read once when the server starts.
warnAboutSharedBucket();

// Before the first query. A transaction whose connection died would keep its
// locks for hours, and the bot and the worker waiting for them.
limitIdleTransactions();

// Runs when the server starts, never while it is built.
export const init: ServerInit = () => {
  keepLogPrivate();
  void announceAudioLimit("web");
};

// What no page caught. SvelteKit's own handler puts the error's stack in the line's
// text, and that begins with a failed query's parameters.
export const handleError: HandleServerError = ({ error, event, status }) => {
  const line = [status, event.request.method, event.url.pathname] as const;
  if (status === 404) console.error("[%d] %s %s", ...line);
  else console.error("[%d] %s %s:", ...line, error);
};

export const handle: Handle = async ({ event, resolve }) => {
  const token = event.cookies.get("session");
  event.locals.user = token ? verifySession(token) : null;
  // Set by the browser; anything but a real zone name is ignored.
  event.locals.timeZone = parseTimeZone(event.cookies.get(TIME_ZONE_COOKIE));

  // Render the saved theme into the <html> tag so SSR produces the correct
  // theme with no flash. With no cookie, the attribute is omitted and the CSS
  // media query follows the system preference.
  const theme = event.cookies.get("theme");
  const themeAttr = theme === "dark" || theme === "light" ? ` data-theme="${theme}"` : "";

  const response = await resolve(event, {
    transformPageChunk: ({ html }) => html.replace("%theme%", themeAttr),
  });
  // Paddle.js may load and frame its checkout only where billing is set up.
  return BILLING_CONFIG ? allowPaddle(response) : response;
};
