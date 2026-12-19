// Uploads that stream from a request straight into the audio bucket, shared
// by both "Upload a session" modes. Nothing here holds a whole file: the
// bucket client sends it on in parts as it arrives.
import { getAudioStorage } from "@rainbot/storage";
import busboy from "busboy";
import path from "node:path";
import { Readable, Transform } from "node:stream";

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

// Reads a multipart/form-data request one part at a time, in the order the
// browser sent them, without buffering it the way request.formData() does.
// A file part must be read (or left alone, and it is drained) before the
// next part comes, so a file can stream on to storage as it arrives.
export async function* multipartParts(
  request: Request,
  limits: busboy.Limits = { fields: 200, fieldSize: 4096, files: 50 },
): AsyncGenerator<MultipartPart> {
  if (!request.body) throw new Error("The request has no body.");
  const parser = busboy({
    headers: { "content-type": request.headers.get("content-type") ?? "" },
    limits,
  });
  const queue: MultipartPart[] = [];
  let finished = false;
  let failure: unknown = null;
  let wake: (() => void) | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };

  parser.on("field", (name, value) => {
    queue.push({ kind: "field", name, value });
    notify();
  });
  parser.on("file", (name, stream, info) => {
    queue.push({
      kind: "file",
      name,
      filename: info.filename ?? "",
      mimeType: info.mimeType,
      stream,
    });
    notify();
  });
  parser.on("close", () => {
    finished = true;
    notify();
  });
  const fail = (error: unknown) => {
    failure ??= error;
    notify();
  };
  parser.on("error", fail);
  const source = Readable.fromWeb(request.body as WebStream);
  source.on("error", fail);
  source.pipe(parser);

  try {
    for (;;) {
      const part = queue.shift();
      if (part) {
        yield part;
        // A file the caller skipped still has to be read past.
        if (part.kind === "file") part.stream.resume();
        continue;
      }
      if (failure) throw failure;
      if (finished) return;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  } finally {
    if (!finished) {
      source.unpipe(parser);
      source.destroy();
    }
  }
}
