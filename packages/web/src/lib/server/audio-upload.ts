// Uploads that stream from a request straight into the audio bucket, shared
// by both "Upload a session" modes. Nothing here holds a whole file: the
// bucket client sends it on in parts as it arrives.
import { getAudioStorage } from "@rainbot/storage";
import { FILE_HEAD_BYTES, fileProblem, type FileProblem } from "$lib/audio-file";
import busboy from "busboy";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { finished as streamFinished } from "node:stream/promises";

// The file's ending as an object key keeps it. ffmpeg goes by content, so one
// that is missing or odd costs nothing.
export function storedExtension(filename: string): string {
  const extension = path.extname(filename).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(extension) ? extension : ".audio";
}

type WebStream = Parameters<typeof Readable.fromWeb>[0];

// Reads past a body nobody will use, since a browser reads no answer before it
// has sent everything.
export async function readPast(body: ReadableStream<Uint8Array> | null): Promise<void> {
  await body?.pipeTo(new WritableStream()).catch(() => undefined);
}

// Streams a body into the audio bucket, unless its first bytes show that it is
// no recording (fileProblem): then it stores nothing and says why.
export async function streamToAudioBucket(
  objectKey: string,
  body: ReadableStream<Uint8Array> | Readable,
  contentType: string,
): Promise<FileProblem | null> {
  const source = body instanceof Readable ? body : Readable.fromWeb(body as WebStream);
  let head: Buffer | null = Buffer.alloc(0);
  let checked!: (problem: FileProblem | null) => void;
  let failed!: (error: unknown) => void;
  const check = new Promise<FileProblem | null>((resolve, reject) => {
    checked = resolve;
    failed = reject;
  });
  // Holds the start back until there is enough of it to look at.
  const file = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!head) return callback(null, chunk);
      head = Buffer.concat([head, chunk]);
      if (head.length < FILE_HEAD_BYTES) return callback();
      const start = head;
      head = null;
      checked(fileProblem(start.subarray(0, FILE_HEAD_BYTES)));
      callback(null, start);
    },
    flush(callback) {
      if (head) {
        checked(fileProblem(head));
        if (head.length > 0) this.push(head);
      }
      callback();
    },
  });
  // Whoever streams it hears of an error too; before that, only this does.
  file.on("error", failed);
  source.on("error", (error) => file.destroy(error));
  source.pipe(file);

  const problem = await check;
  if (problem) {
    source.unpipe(file);
    file.destroy();
    // Read past it, so that what comes after it, or the answer, gets through.
    source.resume();
    return problem;
  }
  try {
    await getAudioStorage().uploadStream(objectKey, file, contentType);
  } catch (error) {
    // As above: a browser reads no answer before it has sent everything.
    source.unpipe(file);
    source.resume();
    throw error;
  }
  return null;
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
      // Browsers send names as they are; busboy takes them for Latin-1.
      defParamCharset: "utf8",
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
      // The one character of a name that browsers write otherwise.
      filename: (info.filename ?? "").replaceAll("%22", '"'),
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
