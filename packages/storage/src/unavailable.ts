// The connection to storage failed, or it stopped answering.
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "ERR_STREAM_PREMATURE_CLOSE",
]);
// Names storage and the SDK give to an answer that says "not now".
const BUSY_NAMES = new Set([
  "TimeoutError",
  "RequestTimeout",
  "SlowDown",
  "ServiceUnavailable",
  "InternalError",
  "ThrottlingException",
  "TooManyRequestsException",
]);

interface StorageError {
  name?: string;
  code?: string;
  cause?: unknown;
  errors?: unknown[];
  $metadata?: { httpStatusCode?: number };
  $response?: { statusCode?: number };
}

// Whether a storage request failed because storage can't be reached or can't
// answer now, so the same request may well work later: no connection, a
// timeout, "too many requests", or a 5xx, which a full disk gives too. An
// answer about the request itself isn't: a missing object or bucket, refused
// credentials. Nor is trouble with this machine's own disk.
export function isStorageUnavailable(error: unknown): boolean {
  for (let depth = 0; error instanceof Object && depth < 5; depth++) {
    const { name, code, cause, errors, $metadata, $response } = error as StorageError;
    const status = $metadata?.httpStatusCode ?? $response?.statusCode;
    if (status !== undefined && status >= 300) {
      if (status === 429 || (status >= 500 && status !== 501)) return true;
      return BUSY_NAMES.has(name ?? "");
    }
    if (NETWORK_CODES.has(code ?? "") || BUSY_NAMES.has(name ?? "")) return true;
    // One attempt per address of the host.
    if (errors?.some((one) => isStorageUnavailable(one))) return true;
    error = cause;
  }
  return false;
}
