import { redirect } from "@sveltejs/kit";
import { pageNames, summaryLine, type WorldPageSummary } from "@rainbot/db";
import type { WorldLinkPage } from "$lib/world";

export function toWorldLinkPages(world: WorldPageSummary[]): WorldLinkPage[] {
  return world.map((page) => ({
    slug: page.slug,
    kind: page.kind,
    name: page.content.name,
    names: pageNames(page.content),
    line: summaryLine(page.content.summary),
    status: page.content.status,
    avatarId: page.avatarId,
  }));
}

// Sends an old address of a world page, from before a rename or merge, on to
// where the page is now. Permanent, and 308 so an avatar upload keeps its
// method and body, but never cached: undoing the change brings the old address
// back and redirects the new one to it, and a cached redirect would then loop.
export function redirectWorldPage(
  setHeaders: (headers: Record<string, string>) => void,
  location: string,
): never {
  setHeaders({ "cache-control": "no-store" });
  throw redirect(308, location);
}
