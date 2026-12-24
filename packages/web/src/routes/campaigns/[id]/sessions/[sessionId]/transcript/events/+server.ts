import { error } from "@sveltejs/kit";
import {
  compareTranscriptLines,
  getCampaignAccess,
  getCampaignCast,
  getRoomProgress,
  getSessionDetail,
  getSessionProgress,
  getSilentRecordings,
  listTranscribedSegments,
  transcriptLines,
  type TranscriptLine,
} from "@rainbot/db";
import { statsWithCharacters, withCharacters } from "$lib/server/transcript-lines";
import type { RequestHandler } from "./$types";

const encoder = new TextEncoder();
const TERMINAL_STATUSES = new Set(["done", "failed"]);

function event(name: string, data: unknown, id?: string): Uint8Array {
  const idLine = id ? `id: ${id}\n` : "";
  return encoder.encode(`${idLine}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Streams lines from clips transcribed at or after `since` (the cursor the
// lines endpoint returned), one batch per poll, with whole-session stats.
export const GET: RequestHandler = async ({ params, locals, request, url }) => {
  if (!locals.user) throw error(401, "Please log in to view this transcript.");

  const [session, access, cast] = await Promise.all([
    getSessionDetail(params.sessionId),
    getCampaignAccess(params.id, locals.user.id),
    getCampaignCast(params.id),
  ]);
  if (!session || session.campaignId !== params.id) throw error(404, "Session not found.");
  if (!access.canAccess) throw error(403, "You cannot view this campaign.");

  const sinceParam = url.searchParams.get("since");
  const since = sinceParam ? new Date(sinceParam) : undefined;
  if (since && Number.isNaN(since.getTime()))
    throw error(400, "Libby couldn't tell where this transcript left off. Reload the page.");

  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const known = new Set<string>();
      let all: TranscriptLine[] = [];
      let cursor: Date | undefined;
      // A session that is gone sends no status, only complete.
      let lastProgress = JSON.stringify({
        status: null,
        waitingFor: null,
        regeneration: null,
        stalled: false,
        worldStalled: false,
        recordingDoubt: null,
        audioKept: null,
      });

      // Lines not seen before, folded into the whole-session list.
      const take = (lines: TranscriptLine[]): TranscriptLine[] => {
        const fresh = lines.filter((line) => !known.has(line.id));
        for (const line of fresh) known.add(line.id);
        if (fresh.length > 0) all = [...all, ...fresh].toSorted(compareTranscriptLines);
        return fresh;
      };
      const advance = (latest: Date | null) => {
        if (latest && (!cursor || latest > cursor)) cursor = latest;
      };
      let lastRoomProgress = "";
      let tick = 0;
      let room = true;
      let lastSilent = "";
      let tracks = true;
      let silentTick = 0;

      void (async () => {
        try {
          // Everything so far, for the stats, then what the client has not seen.
          const [everything, missed] = await Promise.all([
            listTranscribedSegments(session.id),
            since ? listTranscribedSegments(session.id, since) : null,
          ]);
          take(transcriptLines(everything.segments, []));
          advance(everything.latestTranscribedAt);
          let pending = missed ? transcriptLines(missed.segments, []) : [];

          while (true) {
            if (cancelled || request.signal.aborted) return;
            if (pending.length > 0) {
              controller.enqueue(
                event("lines", {
                  lines: withCharacters(pending, cast),
                  stats: statsWithCharacters(all, cast),
                }),
              );
            }

            await wait(1_000, request.signal);
            if (cancelled || request.signal.aborted) return;
            const [segments, progress] = await Promise.all([
              listTranscribedSegments(session.id, cursor),
              getSessionProgress(session.id),
            ]);
            const status = progress?.status ?? null;
            const waitingFor = progress?.waitingFor ?? null;
            // A finished session being regenerated stays done; the stream
            // follows the run until it publishes or fails.
            const regeneration = progress?.regeneration ?? null;
            // Libby stopped partway through, as the failures page lists it.
            const stalled = progress?.stalled ?? false;
            // Its world update stopped, by the same rule.
            const worldStalled = progress?.worldStalled ?? false;
            // Why it may not be recording although its status says so.
            const recordingDoubt = progress?.recordingDoubt ?? null;
            // How long the audio she still needs is kept.
            const audioKept = progress?.audioKept ?? null;
            if (cancelled || request.signal.aborted) return;
            pending = take(transcriptLines(segments.segments, []));
            advance(segments.latestTranscribedAt);

            const current = JSON.stringify({
              status,
              waitingFor,
              regeneration,
              stalled,
              worldStalled,
              recordingDoubt,
              audioKept,
            });
            // A room recording also reports its steps, a little less often.
            if (room && (tick++ % 3 === 0 || current !== lastProgress)) {
              const roomProgress = await getRoomProgress(session.id);
              room = roomProgress !== null;
              const serialized = roomProgress ? JSON.stringify(roomProgress) : "";
              if (roomProgress && serialized !== lastRoomProgress) {
                lastRoomProgress = serialized;
                controller.enqueue(event("progress", roomProgress));
              }
            }
            // A per-player upload also reports the files without speech, as they are
            // searched. Always when the status changes, so also before the stream ends.
            if (tracks && (silentTick++ % 5 === 0 || current !== lastProgress)) {
              const silent = await getSilentRecordings(session.id);
              tracks = silent !== null;
              const serialized = JSON.stringify(silent);
              if (silent && serialized !== lastSilent) {
                lastSilent = serialized;
                controller.enqueue(event("silent", silent));
              }
            }
            if (current !== lastProgress) {
              lastProgress = current;
              controller.enqueue(
                event("status", {
                  status,
                  waitingFor,
                  regeneration,
                  stalled,
                  worldStalled,
                  recordingDoubt,
                  audioKept,
                }),
              );
            }
            if (!status || (TERMINAL_STATUSES.has(status) && !regeneration)) {
              if (pending.length > 0) {
                controller.enqueue(
                  event("lines", {
                    lines: withCharacters(pending, cast),
                    stats: statsWithCharacters(all, cast),
                  }),
                );
              }
              controller.enqueue(event("complete", { status }));
              controller.close();
              return;
            }

            controller.enqueue(encoder.encode(": keepalive\n\n"));
          }
        } catch (streamError) {
          if (!cancelled && !request.signal.aborted) controller.error(streamError);
        }
      })();
    },
    cancel() {
      cancelled = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream",
      "X-Accel-Buffering": "no",
    },
  });
};
