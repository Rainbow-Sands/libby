// Uploads that stream from a request straight into the audio bucket, shared
// by both "Upload a session" modes. Nothing here holds a whole file: the
// bucket client sends it on in parts as it arrives.
import { getAudioStorage } from "@rainbot/storage";
import busboy from "busboy";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { finished as streamFinished } from "node:stream/promises";

const AUDIO_EXTENSIONS = new Set([
  ".aac",
  ".flac",
  ".m4a",
  ".mp3",
  ".mp4",
  ".oga",
  ".ogg",
  ".opus",
  ".wav",
  ".webm",
]);

// The file's lower-cased extension when it is an audio format Libby reads.
export function audioExtension(filename: string): string | null {
  const extension = path.extname(filename).toLowerCase();
  return AUDIO_EXTENSIONS.has(extension) ? extension : null;
}

type WebStream = Parameters<typeof Readable.fromWeb>[0];

// Streams a body into the audio bucket and says how many bytes it held.
export async function streamToAudioBucket(
  objectKey: string,
  body: ReadableStream<Uint8Array> | Readable,
  contentType: string,
): Promise<number> {
  const source = body instanceof Readable ? body : Readable.fromWeb(body as WebStream);
  let bytes = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  source.on("error", (error) => counted.destroy(error));
  source.pipe(counted);
  await getAudioStorage().uploadStream(objectKey, counted, contentType);
  return bytes;
}

export type MultipartPart =
  | { kind: "field"; name: string; value: string }
  | { kind: "file"; name: string; filename: string; mimeType: string; stream: Readable };

export const MULTIPART_LIMITS = { fields: 200, fieldSize: 4096, files: 50 } as const;

// A form Libby can't take as sent: over a limit or not well-formed. The
// message is for the person who sent it, and the request is a 400.
export class MultipartFormError extends Error {}

// Reads a multipart/form-data request one part at a time, in the order the
// browser sent them, without buffering it the way request.formData() does.
// A file part must be read (or left alone, and it is drained) before the
// next part comes, so a file can stream on to storage as it arrives.
//
// If the request body fails (the browser disconnects, or the body goes over
// BODY_SIZE_LIMIT), the file being read fails with it, so whatever is
// streaming it to storage stops and aborts. If the caller stops early, the
// rest of the body is read past without parsing it, so the browser still
// gets the response.
export async function* multipartParts(
  request: Request,
  limits: busboy.Limits = MULTIPART_LIMITS,
): AsyncGenerator<MultipartPart> {
  if (!request.body) throw new MultipartFormError("Libby didn't receive any recordings.");
  let parser: busboy.Busboy;
  try {
    parser = busboy({
      headers: { "content-type": request.headers.get("content-type") ?? "" },
      limits,
    });
  } catch {
    throw new MultipartFormError("Libby couldn't read that upload. Reload the page and try again.");
  }
  const queue: MultipartPart[] = [];
  let finished = false;
  let sourceFailed = false;
  let failure: unknown = null;
  let wake: (() => void) | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };
  const fail = (error: unknown) => {
    failure ??= error;
    notify();
  };
  const unreadable = () =>
    fail(new MultipartFormError("Libby couldn't read that upload. Reload the page and try again."));

  parser.on("field", (name, value, info) => {
    if (info.nameTruncated || info.valueTruncated) return unreadable();
    queue.push({ kind: "field", name, value });
    notify();
  });
  parser.on("file", (name, stream, info) => {
    // Tearing the parser down errors the file being read. Whoever streams
    // it listens for that; a file nobody reads must not crash the process.
    stream.on("error", () => undefined);
    queue.push({
      kind: "file",
      name,
      filename: info.filename ?? "",
      mimeType: info.mimeType,
      stream,
    });
    notify();
  });
  parser.on("filesLimit", () =>
    fail(new MultipartFormError(`Libby can take up to ${limits.files} recordings in one upload.`)),
  );
  parser.on("fieldsLimit", unreadable);
  parser.on("partsLimit", unreadable);
  parser.on("close", () => {
    finished = true;
    notify();
  });
  parser.on("error", () => {
    if (!sourceFailed) unreadable();
  });
  const source = Readable.fromWeb(request.body as WebStream);
  source.on("error", (error) => {
    sourceFailed = true;
    fail(error);
    // Ends the file being read with the same error, so its upload aborts.
    parser.destroy(error);
  });
  source.pipe(parser);

  try {
    for (;;) {
      if (failure) throw failure;
      const part = queue.shift();
      if (part) {
        yield part;
        // A file the caller skipped still has to be read past.
        if (part.kind === "file") part.stream.resume();
        continue;
      }
      if (finished) return;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  } finally {
    if (!finished) {
      source.unpipe(parser);
      parser.destroy();
      if (sourceFailed) {
        source.destroy();
      } else {
        // Read past the rest unparsed: closing the connection now would show
        // the browser a reset instead of Libby's answer.
        source.resume();
        await streamFinished(source).catch(() => undefined);
      }
    }
  }
}
