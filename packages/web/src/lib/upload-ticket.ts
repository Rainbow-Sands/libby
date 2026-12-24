// The name a browser gives an upload, so that sending it again after a lost
// answer adds no second session. It is kept until the answer has come, also
// through a reload of the page: the same files chosen again get the same name.

export interface UploadTicket {
  id: string;
  // It was sent before, and what became of it isn't known here.
  sentBefore: boolean;
  // Whether a reload of the page keeps it.
  lasts: boolean;
}

// For a browser that keeps nothing.
const inThisPage = new Map<string, string>();

function key(campaignId: string, files: readonly File[], speakers: readonly string[]): string {
  const content = files.map(({ name, size, lastModified }) => [name, size, lastModified]);
  return `libby-upload:${campaignId}:${JSON.stringify([content, speakers])}`;
}

export function uploadTicket(
  campaignId: string,
  files: readonly File[],
  speakers: readonly string[] = [],
): UploadTicket & { forget: () => void } {
  const name = key(campaignId, files, speakers);
  const known = stored(() => localStorage.getItem(name)) ?? inThisPage.get(name) ?? null;
  // Not crypto.randomUUID, which a page served without https doesn't have.
  const id =
    known ??
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  inThisPage.set(name, id);
  stored(() => localStorage.setItem(name, id));
  return {
    id,
    sentBefore: known !== null,
    lasts: stored(() => localStorage.getItem(name)) === id,
    forget: () => {
      inThisPage.delete(name);
      stored(() => localStorage.removeItem(name));
    },
  };
}

function stored<T>(use: () => T): T | null {
  try {
    return use();
  } catch {
    return null;
  }
}

export type UploadFate =
  | { state: "saved"; url: string }
  | { state: "pending" | "deleted" | "none" }
  // Libby didn't answer, or is still at it.
  | { state: "unknown" };

const ASK_AGAIN_MS = 3_000;

// What became of an upload whose answer was lost. Libby may be back in a moment,
// or still be storing the last of it, so it asks for up to `patienceMs`.
export async function uploadFate(
  campaignId: string,
  kind: "room" | "tracks",
  id: string,
  patienceMs = 60_000,
): Promise<UploadFate> {
  const until = Date.now() + patienceMs;
  for (;;) {
    try {
      const response = await fetch(`/campaigns/${campaignId}/ingest/uploads/${id}?kind=${kind}`, {
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) {
        const { state, url } = await response.json();
        if (state === "saved") return { state, url };
        if (state === "pending" || state === "deleted" || state === "none") return { state };
      }
    } catch {
      // Asked again below.
    }
    if (Date.now() + ASK_AGAIN_MS > until) return { state: "unknown" };
    await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
  }
}
