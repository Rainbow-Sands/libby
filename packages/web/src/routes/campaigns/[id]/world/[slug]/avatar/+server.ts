import { error, json, redirect } from "@sveltejs/kit";
import {
  clearWorldPageAvatar,
  findWorldRedirect,
  getCampaignAccess,
  getWorldPageRef,
  setWorldPageAvatar,
} from "@rainbot/db";
import { redirectWorldPage } from "$lib/server/world";
import { avatarHref } from "$lib/world";
import { avatarObjectKey, bytesContentHash, getArtifactStorage } from "@rainbot/storage";
import type { RequestEvent, RequestHandler } from "./$types";

// The browser crops and resizes before uploading, so a real avatar is far
// below this.
const MAX_BYTES = 2 * 1024 * 1024;

const FORMATS = {
  "image/webp": {
    extension: "webp",
    matches: (bytes: Uint8Array) => ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP",
  },
  "image/png": {
    extension: "png",
    matches: (bytes: Uint8Array) =>
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => bytes[i] === byte),
  },
  "image/jpeg": {
    extension: "jpg",
    matches: (bytes: Uint8Array) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  },
} as const;

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

// The page a member may see, or a redirect from an old slug of a page since
// renamed or merged to the same address under its current slug.
async function campaignPage(event: RequestEvent, userId: string) {
  const { params, url, setHeaders } = event;
  const [access, page] = await Promise.all([
    getCampaignAccess(params.id, userId),
    getWorldPageRef(params.id, params.slug),
  ]);
  if (!access.canAccess) throw error(403, "You cannot edit this campaign.");
  if (page) return page;
  const moved = await findWorldRedirect(params.id, params.slug);
  if (moved && moved !== params.slug) {
    redirectWorldPage(
      setHeaders,
      `/campaigns/${params.id}/world/${encodeURIComponent(moved)}/avatar${url.search}`,
    );
  }
  throw error(404, "There is no such page in this world.");
}

// Every campaign member may change any page's avatar.
async function editablePage(event: RequestEvent) {
  const { locals, request, url } = event;
  if (!locals.user) throw error(401, "Please log in to change avatars.");
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin)
    throw error(403, "Libby only takes avatar changes made on this site.");
  return { page: await campaignPage(event, locals.user.id), userId: locals.user.id };
}

// The picture the page shows now.
export const GET: RequestHandler = async (event) => {
  if (!event.locals.user) throw error(401, "Please log in to see avatars.");
  const page = await campaignPage(event, event.locals.user.id);
  const href = avatarHref(event.params.id, page.avatarId);
  if (!href) throw error(404, "This page has no avatar.");
  event.setHeaders({ "cache-control": "no-store" });
  throw redirect(302, href);
};

export const POST: RequestHandler = async (event) => {
  const { page, userId } = await editablePage(event);

  const contentType = event.request.headers.get("content-type")?.split(";")[0].trim() ?? "";
  const format = FORMATS[contentType as keyof typeof FORMATS];
  if (!format) throw error(415, "Avatars must be WebP, PNG or JPEG pictures.");

  const length = Number(event.request.headers.get("content-length") ?? 0);
  if (length > MAX_BYTES) throw error(413, "That picture is too large.");
  const bytes = new Uint8Array(await event.request.arrayBuffer());
  if (bytes.byteLength === 0) throw error(400, "The upload was empty.");
  if (bytes.byteLength > MAX_BYTES) throw error(413, "That picture is too large.");
  if (!format.matches(bytes)) throw error(415, "That file is not the picture it claims to be.");

  const sha256 = bytesContentHash(bytes);
  const storage = getArtifactStorage();
  const objectKey = avatarObjectKey(event.params.id, page.id, sha256, format.extension);
  await storage.uploadBytes(objectKey, bytes, contentType);
  const avatarId = await setWorldPageAvatar(
    page.id,
    { bucket: storage.bucket, objectKey, contentType, byteSize: bytes.byteLength, sha256 },
    userId,
  );
  return json({ avatarId });
};

// Removing an avatar only stops showing it; the image stays in storage.
export const DELETE: RequestHandler = async (event) => {
  const { page } = await editablePage(event);
  await clearWorldPageAvatar(page.id);
  return new Response(null, { status: 204 });
};
