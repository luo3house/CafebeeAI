import type { TurboModule } from 'react-native'
import { TurboModuleRegistry } from 'react-native'

/**
 * TurboModule spec for the remote runner's transport.
 *
 * WHY NATIVE AT ALL: React Native's XHR/fetch ride the platform trust store, and JS cannot point a single request at
 * a different trust anchor. A runner reached over IP HTTPS uses a leaf signed by the APP's OWN CA, so the client must
 * pin that CA itself. Doing it natively (OkHttp + a KeyStore containing only our CA) means:
 *   - nothing is installed into the Android trust store, and no `network_security_config` exists in the manifest;
 *   - the LLM XHR keeps the system trust store, so there is no global MITM gap (rule 40);
 *   - uploads stream from a file path and downloads land straight in a cache file, never through JS memory.
 *
 * The SAME transport also serves plain `http://` endpoints (the app allows them explicitly): passing an empty `caDer`
 * selects an ordinary client with no pinning. One transport for both schemes keeps streaming, cancellation and the
 * file-backed bodies identical, instead of maintaining a second JS-side implementation with different memory
 * behaviour and its own SSE parser.
 *
 * `randomBytes` is synchronous on purpose (core/runner-tls.ts assembles ASN.1 DER synchronously). `request` returns a
 * request id synchronously and reports progress through events, so the caller can cancel by id.
 */
export interface Spec extends TurboModule {
  addListener(eventType: string): void
  removeListeners(count: number): void

  /** `length` cryptographically secure bytes, base64 (no wrap). Empty string when length <= 0. */
  randomBytes(length: number): string

  /**
   * Start a request against a runner. JSON payload:
   * `{ id, method, url, caDer?, headers?, body?, bodyPath?, responsePath? }`
   *
   * `caDer` is the CA certificate as base64 DER (`MII...`, no PEM armor); empty/absent means "no pinning" and is
   * only valid for an `http://` URL. Returns the request id it registered (echoing `id`).
   */
  request(payload: string): string

  /** Abort by id: `Call.cancel()` closes the socket, which is exactly how the runner kills the command. */
  cancel(requestId: string): void
}

export const NativeRunnerHttp = TurboModuleRegistry.get<Spec>('RunnerHttp')

/** Device event carrying one request's progress. */
export const RUNNER_HTTP_EVENT = 'RunnerHttpEvent'

export type RunnerHttpEvent =
  /** A chunk of the response body as text (SSE lines arrive this way) */
  | { id: string; t: 'text'; data: string }
  /** The request finished; `status` is the HTTP status (0 when the response never started). `path` when it was written to disk. */
  | { id: string; t: 'end'; status: number; path?: string }
  /** Transport-level failure (TLS pin mismatch, DNS, connect, ...). `code` is a stable en-US token. */
  | { id: string; t: 'error'; code: string; message: string }