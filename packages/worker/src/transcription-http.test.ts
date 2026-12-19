import { expect, test } from "vitest";
import { classifyTranscriptionFailure } from "./transcription-http.ts";

test.each([408, 409, 425, 429])("%i is retried", (status) => {
  expect(classifyTranscriptionFailure(status)).toBe("retry");
});

test.each([400, 413, 415, 422])("%i is unrecoverable", (status) => {
  expect(classifyTranscriptionFailure(status, '{"error":{"message":"Invalid file format."}}')).toBe(
    "unrecoverable",
  );
});

test.each([500, 502, 503, 504])("server error %i is retried", (status) => {
  expect(classifyTranscriptionFailure(status)).toBe("retry");
});

test("501 Not Implemented means the model or server cannot transcribe audio", () => {
  expect(classifyTranscriptionFailure(501, "Not Implemented")).toBe("unsupported");
});

test.each([404, 405])("%i means the model or endpoint does not exist", (status) => {
  expect(classifyTranscriptionFailure(status)).toBe("unsupported");
});

test.each([401, 403])("%i means the provider refuses Libby's key", (status) => {
  expect(classifyTranscriptionFailure(status)).toBe("refused");
});

test.each([
  '{"error":{"message":"The model `whisper-2` does not exist","code":"model_not_found"}}',
  '{"error":{"message":"This model does not support audio transcription."}}',
  '{"error":"unknown model: gpt-4o"}',
  "model gemma3 not found",
])("a 400 that blames the model is a configuration problem: %s", (body) => {
  expect(classifyTranscriptionFailure(400, body)).toBe("unsupported");
});

test.each([
  '{"model":"whisper-large-v3","error":"audio file is invalid"}',
  '{"error":{"message":"Invalid file format. Supported formats: flac, mp3, ogg"}}',
  "Could not decode audio for model whisper-1: file is invalid",
])("a 400 about the clip stays unrecoverable even if it names the model: %s", (body) => {
  expect(classifyTranscriptionFailure(400, body)).toBe("unrecoverable");
});
