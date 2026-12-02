/**
 * Remote runner wire protocol (rule 40) - the APP half.
 *
 * Hand-synchronized with `packages/cafebeeai-runner/src/protocol.ts`: the two files must carry identical names and
 * shapes, changed together in one commit. There is no shared source because Metro cannot import across packages.
 * The human-readable spec is `docs/runner-protocol.md`.
 *
 * Trust: HTTPS with a leaf signed by the app-owned CA; the native client pins that CA's PUBLIC KEY, so the platform
 * trust store is irrelevant here and the LLM's XHR keeps its own (rule 40).
 */

/** Bumped on a breaking change; `/v1/health` reports it and a mismatch is a hard failure. */
export const RUNNER_PROTOCOL_VERSION = 1

/** Hard limits. Exceeding any of them fails loudly - nothing is silently truncated. */
export const RUNNER_LIMITS = {
  uploadMaxBytes: 20 * 1024 * 1024,
  uploadMaxFiles: 2000,
  downloadMaxBytes: 50 * 1024 * 1024,
  downloadMaxFiles: 200,
  /** What the MODEL sees; the stream itself is not trimmed */
  outputTailBytes: 32 * 1024,
  execMinMs: 10 * 1000,
  execMaxMs: 1800 * 1000,
  execDefaultMs: 300 * 1000,
} as const

/** Error codes shared with the runner (en-US, model-facing). */
export type RunnerErrorCode =
  | "auth_failed"
  | "protocol_mismatch"
  | "net_unreachable"
  | "tls_untrusted"
  | "env_gone"
  | "exec_timeout"
  | "exec_cancelled"
  | "upload_too_large"
  | "download_too_large"
  | "zip_bomb"
  | "prescript_failed"
  | "template_missing"
  | "runner_busy"
  | "invalid_path"
  | "bad_request"
  | "internal"

/** One SSE event of an exec stream. */
export type RunnerExecEvent =
  | { t: "stdout"; b64: string }
  | { t: "stderr"; b64: string }
  | { t: "exit"; code: number }
  | { t: "error"; code: RunnerErrorCode; message: string }

export interface RunnerHealth {
  protocol: number
  version: string
  templates: string[]
  host: string
  uptimeSec: number
}

/**
 * Envelope returned by every client call. Deliberately never throws: callers hand `error` straight to the model, and
 * a thrown exception in a tool executor would surface as an opaque "Tool execution failed" instead.
 */
export interface RunnerResult<T> {
  ok: boolean
  value?: T
  /** en-US message already shaped for the model (prefixed with the code where it matters) */
  error?: string
  /** Machine token, so the caller can apply the retry/self-heal rules */
  code?: RunnerErrorCode
  /** True when the user's stop/preempt caused it (never treated as a tool failure) */
  cancelled?: boolean
}

/**
 * Incremental SSE reader with a line-tail cache.
 *
 * The transport hands over arbitrary chunk boundaries (they have nothing to do with `\n`), so an unfinished line must
 * survive to the next chunk. Only `data:` lines carry payloads; comments/keep-alives are ignored, and a malformed
 * payload is skipped rather than thrown - a single bad frame must not destroy a running command's UI.
 */
export class RunnerSseReader {
  private pending = ""
  private readonly onEvent: (event: RunnerExecEvent) => void

  constructor(onEvent: (event: RunnerExecEvent) => void) {
    this.onEvent = onEvent
  }

  feed(chunk: string): void {
    const lines = (this.pending + chunk).split("\n")
    this.pending = lines.pop() ?? ""
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "")
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (!payload) continue
      try {
        this.onEvent(JSON.parse(payload) as RunnerExecEvent)
      } catch {
        // Ignore an unparseable frame: keep-alives and partial junk must not abort the stream.
      }
    }
  }

  /** Bytes still buffered (used to detect a stream that ended mid-frame). */
  get remainder(): string {
    return this.pending
  }
}

/** Decode the base64 stdout/stderr payloads the runner sends (binary-safe on the wire). */
export function decodeExecChunk(b64: string): string {
  try {
    const binary = atob(b64)
    // The runner sends UTF-8 bytes; rebuild the string so multi-byte characters survive a chunk boundary.
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    let out = ""
    for (let i = 0; i < bytes.length; ) {
      const b0 = bytes[i++]
      let cp: number
      if (b0 < 0x80) cp = b0
      else if ((b0 & 0xe0) === 0xc0) cp = ((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f)
      else if ((b0 & 0xf0) === 0xe0) cp = ((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)
      else cp = ((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)
      out += String.fromCodePoint(cp)
    }
    return out
  } catch {
    return ""
  }
}

/** Keep the END of the output: that is where a failure is (rule 40, same policy as the old build log tail). */
export function tailOutput(text: string, cap: number = RUNNER_LIMITS.outputTailBytes): string {
  if (text.length <= cap) return text
  return `[... output truncated: showing the last ${Math.round(cap / 1024)} KB]\n${text.slice(text.length - cap)}`
}