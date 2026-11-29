import type { TurboModule } from 'react-native'
import { TurboModuleRegistry } from 'react-native'

export interface Spec extends TurboModule {
  /**
   * Start (or re-target) the loopback document server and return its origin, e.g. "http://127.0.0.1:41234".
   * The server binds 127.0.0.1 only and always answers `/` with `document`, carrying the
   * Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy pair that turns the origin into a
   * cross-origin-isolated secure context (SharedArrayBuffer + service workers).
   * A second call while running just swaps the served document; the port is stable for the app process.
   */
  startServer(document: string): Promise<string>
  /** Stop the server and free the port. Safe to call when it is not running. */
  stopServer(): Promise<boolean>
}

/**
 * `get` (not getEnforcing) on purpose: a JS-only reload against an APK built before this module
 * existed boots normally and every helper reports "unavailable" instead of crashing at startup.
 */
export const NativeSandboxSrv = TurboModuleRegistry.get<Spec>('SandboxSrv')