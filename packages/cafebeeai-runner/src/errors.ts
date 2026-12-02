/**
 * Error plumbing: one class carries both the model-facing code and the HTTP status, so a route never has to
 * decide twice. `message` is always en-US (rule 14 on the app side; the runner mirrors it because these strings
 * reach the model).
 */
import type { ErrorCode } from "./protocol.js"

const STATUS: Record<ErrorCode, number> = {
  auth_failed: 401,
  net_unreachable: 503,
  tls_untrusted: 495, // nginx's convention; the app maps the code, not the status
  env_gone: 410,
  exec_timeout: 408,
  exec_cancelled: 499,
  upload_too_large: 413,
  download_too_large: 413,
  zip_bomb: 413,
  runner_busy: 429,
  // Produced by the app, never by this server; present so the shared code table stays complete.
  runner_missing: 400,
  invalid_path: 400,
  bad_request: 400,
  internal: 500,
}

export class RunnerError extends Error {
  readonly code: ErrorCode
  readonly status: number

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = "RunnerError"
    this.code = code
    this.status = STATUS[code]
  }
}

export function isRunnerError(value: unknown): value is RunnerError {
  return value instanceof RunnerError
}

/** Last-resort envelope for a thrown non-RunnerError (never leaks a stack trace to the model). */
export function toRunnerError(value: unknown): RunnerError {
  if (isRunnerError(value)) return value
  const message = value instanceof Error ? value.message : String(value)
  return new RunnerError("internal", `Runner internal error: ${message}`)
}