import type { SessionUser } from "$lib/server/session";

declare global {
  namespace App {
    interface Locals {
      user: SessionUser | null;
      // The reader's IANA time zone from the tz cookie, or null.
      timeZone: string | null;
    }
  }
}

// oxlint-disable-next-line unicorn/require-module-specifiers -- keeps this declaration file a module
export {};
