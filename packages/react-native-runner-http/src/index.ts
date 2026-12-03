/**
 * JS facade over the RunnerHttp native module: OS entropy + the transport for the remote runner (both schemes).
 *
 * Three surfaces:
 *  - `secureRandomBytes(n)` - synchronous, `null` when unavailable (never a zeroed buffer).
 *  - `runnerRequest(...)` - one request, resolved through events. `text` chunks feed SSE parsing (the line-tail
 *    parser lives here so both the LLM client and this one keep the same shape); `responsePath` makes the body stream
 *    straight to a file; `cancel()` closes the socket, which the runner interprets as "kill the command".
 *  - `isSecureRandomAvailable()`.
 *
 * Everything degrades to a typed failure when the native module is absent (old APK / JS-only reload) instead of
 * throwing at import time, so the app still boots.
 *
 * The CA crosses the bridge as **base64 DER** (`MII...`), never PEM: the JS side already produced the DER bytes, and
 * skipping the armor removes a parsing step that could disagree with the native side.
 */
import { DeviceEventEmitter } from 'react-native'
import { NativeRunnerHttp, RUNNER_HTTP_EVENT } from './NativeRunnerHttp'

export { NativeRunnerHttp, RUNNER_HTTP_EVENT }

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/[\s\r\n]+/g, '').replace(/=+$/, '')
  const out: number[] = []
  let buffer = 0
  let bits = 0
  for (const char of clean) {
    const value = BASE64_ALPHABET.indexOf(char)
    if (value < 0) continue
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((buffer >> bits) & 0xff)
    }
  }
  return new Uint8Array(out)
}

/** True when this build can produce OS-backed entropy. */
export function isSecureRandomAvailable(): boolean {
  return NativeRunnerHttp !== undefined && NativeRunnerHttp !== null
}

/**
 * `length` bytes from `java.security.SecureRandom`, or `null` when the module is unavailable / the call fails.
 * `null` is deliberately NOT an empty/zeroed buffer: a P-256 key made of zeros is not a key.
 */
export function secureRandomBytes(length: number): Uint8Array | null {
  if (!NativeRunnerHttp) return null
  if (!Number.isInteger(length) || length <= 0) return null
  try {
    const encoded = NativeRunnerHttp.randomBytes(length)
    if (typeof encoded !== 'string' || !encoded) return null
    const bytes = base64ToBytes(encoded)
    // A short read would silently weaken the key, so any length mismatch is a failure.
    return bytes.length === length ? bytes : null
  } catch {
    return null
  }
}

export interface RunnerRequestInit {
  method: 'GET' | 'POST'
  url: string
  /**
   * The app-owned CA certificate as base64 DER. Present = pin this CA (HTTPS). Absent = no pinning, which is only
   * legal for an explicit `http://` endpoint (the native side refuses an unpinned https URL).
   */
  caDer?: string
  headers?: Record<string, string>
  /** Inline text body (JSON requests) */
  body?: string
  bodyContentType?: string
  /** Send this file as the body, streamed natively (uploads; keeps a 20 MB zip out of JS memory) */
  bodyPath?: string
  /** Write the response body here instead of emitting it as `text` (downloads) */
  responsePath?: string
  /** Fired per response chunk as text (SSE lines arrive this way, boundaries arbitrary) */
  onText?: (chunk: string) => void
}

export interface RunnerResponse {
  status: number
  /** Set when `responsePath` was used */
  path?: string
  /** Transport failure token (`tls_untrusted` / `net_unreachable`) */
  errorCode?: string
  errorMessage?: string
}

let requestSeq = 0

/**
 * One request. Never rejects: a transport failure comes back as `errorCode` so the caller maps it onto the shared
 * taxonomy instead of untangling an exception.
 *
 * `signal` abort -> `cancel()` -> socket closed -> the runner kills that command's process group (rule 40).
 */
export function runnerRequest(init: RunnerRequestInit, signal?: AbortSignal): Promise<RunnerResponse> {
  return new Promise<RunnerResponse>((resolve) => {
    // Captured as a local: the null guard's narrowing does not survive into the closures below (an imported
    // binding is re-checked by TS at each use), and every use in this function legitimately assumes it exists.
    const native = NativeRunnerHttp
    if (!native) {
      resolve({ status: 0, errorCode: 'net_unreachable', errorMessage: 'The runner transport module is not available in this build.' })
      return
    }
    if (signal?.aborted) {
      resolve({ status: 0, errorCode: 'exec_cancelled', errorMessage: 'Cancelled before the request started.' })
      return
    }

    const id = `rh_${Date.now()}_${requestSeq++}`
    let settled = false

    const finish = (result: RunnerResponse) => {
      if (settled) return
      settled = true
      sub.remove()
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const onAbort = () => {
      if (settled) return
      try {
        native.cancel(id)
      } catch {
        // call may already be gone
      }
      finish({ status: 0, errorCode: 'exec_cancelled', errorMessage: 'The connection was closed; the command was terminated.' })
    }

    const sub = DeviceEventEmitter.addListener(RUNNER_HTTP_EVENT, (raw: unknown) => {
      const payload = parseEvent(raw)
      if (!payload || payload.id !== id) return
      if (payload.t === 'text') {
        // payload fields are `unknown` (the wire shape is checked, not typed): narrow before handing them on.
        init.onText?.(typeof payload.data === 'string' ? payload.data : '')
        return
      }
      if (payload.t === 'end') {
        finish({
          status: typeof payload.status === 'number' ? payload.status : 0,
          path: typeof payload.path === 'string' ? payload.path : undefined,
        })
        return
      }
      finish({
        status: 0,
        errorCode: typeof payload.code === 'string' ? payload.code : 'net_unreachable',
        errorMessage: typeof payload.message === 'string' ? payload.message : 'The request failed.',
      })
    })

    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      native.request(
        JSON.stringify({
          id,
          method: init.method,
          url: init.url,
          caDer: init.caDer,
          headers: init.headers ?? {},
          body: init.body,
          bodyContentType: init.bodyContentType,
          bodyPath: init.bodyPath,
          responsePath: init.responsePath,
        })
      )
    } catch (err) {
      finish({ status: 0, errorCode: 'net_unreachable', errorMessage: (err as Error)?.message ?? String(err) })
    }
  })
}

interface RawEvent {
  id?: unknown
  t?: unknown
  data?: unknown
  status?: unknown
  path?: unknown
  code?: unknown
  message?: unknown
}

/** Native emits `{ json: "<payload>" }` (one string keeps the bridge marshalling trivial). */
function parseEvent(raw: unknown): (RawEvent & { id: string; t: string }) | null {
  try {
    const container = raw as { json?: unknown }
    const text = typeof container?.json === 'string' ? container.json : typeof raw === 'string' ? raw : null
    if (!text) return null
    const parsed = JSON.parse(text) as RawEvent
    if (typeof parsed?.id !== 'string' || typeof parsed?.t !== 'string') return null
    return parsed as RawEvent & { id: string; t: string }
  } catch {
    return null
  }
}