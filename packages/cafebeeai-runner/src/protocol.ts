/**
 * Wire protocol constants and types (rule 40).
 *
 * This file is the runner-side half of a hand-synchronized pair: `src/core/runner-protocol.ts` in the app carries
 * the same names and shapes. There is no shared source because Metro cannot import across packages, so the two
 * files are kept identical BY HAND - change both, in one commit.
 *
 * Transport: HTTP or HTTPS. With HTTPS the server presents a leaf certificate signed by the app-owned CA and the
 * app pins that CA's public key; with HTTP there is no transport security at all (the app warns before it is used).
 *
 * There is deliberately NO protocol-version field. `/v1/health` reports the runner's own package version, which is
 * INFORMATIONAL ONLY - nothing branches on it. The rule that replaces the old version gate: the app and the runner
 * must come from the same commit.
 */

/**
 * SSE event names carried inside `data:` lines of an exec stream.
 *
 * `expires_at` (ISO 8601 UTC) is the environment's current idle expiry hint: `lastUsedAt + idle_ttl`. It is the
 * runner's honest upper bound at the moment the frame is built - LRU eviction or a runner restart can make the env
 * disappear earlier, and an in-flight command keeps the reaper away longer. The app uses it only to prune its own
 * stale env records; `env_gone` + manifest replay stays the final truth.
 */
export type ExecEvent =
  | { t: "stdout"; b64: string }
  | { t: "stderr"; b64: string }
  | { t: "exit"; code: number; expires_at: string }
  | { t: "error"; code: ErrorCode; message: string; expires_at?: string }

/**
 * Model-facing error taxonomy (en-US). The app translates these codes into sentences; the runner always sends
 * `{ code, message }` and never a bare HTTP status for a semantics failure, because the model has to be able to
 * tell "your command timed out" from "the endpoint is misconfigured".
 */
export const ERROR_CODES = [
  "auth_failed",
  "net_unreachable",
  "tls_untrusted",
  "env_gone",
  "exec_timeout",
  "exec_cancelled",
  "upload_too_large",
  "download_too_large",
  "zip_bomb",
  "runner_busy",
  /** App-side only: the requested `runner_id` matches no registry entry. Never produced by this server. */
  "runner_missing",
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
  /** Generic JSON body cap (commands, release calls) */
  jsonMaxBytes: 64 * 1024,
} as const

/**
 * `/v1/health` response. The route requires the bearer token like every other route - a successful answer therefore
 * proves both liveness and a correct token. The payload deliberately carries nothing about host configuration:
 * `before_script` used to be reported as a boolean and is not any more (host setup is host business).
 */
export interface HealthResponse {
  /** The runner package's own version. Display only - never used for compatibility decisions. */
  version: string
  /** Informational; the app never branches on it */
  host: string
  uptimeSec: number
  /** Whether this instance is serving TLS (mirrors `ssl_enable`) */
  tls: boolean
}

/** `/v1/envs` takes no body at all: an environment is just an empty workspace now. */
export interface CreateEnvResponse {
  env_id: string
  /** Idle expiry hint, ISO 8601 UTC (`lastUsedAt + idle_ttl`); see `ExecEvent`. */
  expires_at: string
}

export interface UploadResponse {
  /** Number of files written */
  files: number
  /** Total uncompressed bytes written */
  bytes: number
  /** Idle expiry hint after this upload, ISO 8601 UTC (`lastUsedAt + idle_ttl`). */
  expires_at: string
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