// Types for request-timeout.js, which stays plain JavaScript so the Docker
// image can run it beside the build without compiling anything.
export declare const DEFAULT_REQUEST_TIMEOUT_SECONDS: number;
export declare const MAX_REQUEST_TIMEOUT_SECONDS: number;
export declare function requestTimeoutMs(value: string | undefined): number;
