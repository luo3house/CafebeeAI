/**
 * Wire protocol constants and types (rule 40).
 *
 * This file is the runner-side half of a hand-synchronized pair: `src/core/runner-protocol.ts` in the app carries
 * the same names and shapes. There is no shared source because Metro cannot import across packages, so the two
 * files are kept identical BY HAND - change both, in one commit.
 *
 * Transport: HTTPS with a leaf certificate signed by the app-owned CA. The app pins that CA's public key, so this
 * server never has to present anything the OS trust store recognises.
 */

/** Bumped on any breaking change; `/v1/health` reports it and the app hard-fails on a mismatch. */
export const PROTOCOL_VERSION = 1

/** SSE event names carried inside `data:` lines of an exec stream. */
export type ExecEvent =
  | { t: "stdout"; b64: string }
  | { t: "stderr"; b64: string }
  | { t: "exit"; code: number }
  | { t: "error"; code: ErrorCode; message: string }

/**
 * Model-facing error taxonomy (en-US). The app translates these codes into sentences; the runner always sends
 * `{ code, message }` and never a bare HTTP status for a semantics failure, because the model has to be able to
 * tell "your command timed out" from "the endpoint is misconfigured".
 */
export const ERROR_CODES = [
  "auth_failed",
  "protocol_mismatch",
  "net_unreachable",
  "tls_untrusted",
  "env_gone",
  "exec_timeout",
  "exec_cancelled",
  "upload_too_large",
  "download_too_large",
  "zip_bomb",
  "prescript_failed",
  "template_missing",
  "runner_busy",
  // runner-local additions (not in the app's retry/taxonomy table; they surface as tool failures)
  "invalid_path",
  "bad_request",
  "internal",
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

/** Hard limits. Exceeding any of them is a failure, never a silent truncation. */
export const LIMITS = {
  /** One upload zip, as received */
  uploadMaxBytes: 20 * 1024 * 1024,
  uploadMaxFiles: 2000,
  /** One download zip, as built */
  downloadMaxBytes: 50 * 1024 * 1024,
  downloadMaxFiles: 200,
  /** Tail kept for error messages (the exec stream itself is not trimmed) */
  logTailBytes: 32 * 1024,
  execMinMs: 10 * 1000,
  execMaxMs: 1800 * 1000,
  execDefaultMs: 300 * 1000,
  prescriptTimeoutMs: 300 * 1000,
  /** Generic JSON body cap (commands, release calls) */
  jsonMaxBytes: 64 * 1024,
} as const

export interface HealthResponse {
  protocol: number
  version: string
  /** Template names this instance can create environments from */
  templates: string[]
  /** Informational; the app never branches on it */
  host: string
  uptimeSec: number
}

export interface CreateEnvRequest {
  template: string
}

export interface CreateEnvResponse {
  env_id: string
  template: string
  /** Wall-clock ms of the prescript, for the human reading logs */
  prescriptMs: number
}

export interface UploadResponse {
  /** Number of files written */
  files: number
  /** Total uncompressed bytes written */
  bytes: number
}

export interface ExecRequest {
  cmd: string
  timeout_ms?: number
}

export interface DownloadRequest {
  path: string
}

export interface ReleaseResponse {
  /** Always true: release is idempotent, a missing env is not an error */
  released: boolean
}

/** Error envelope for every non-2xx JSON response. */
export interface ErrorResponse {
  error: {
    code: ErrorCode
    message: string
  }
}