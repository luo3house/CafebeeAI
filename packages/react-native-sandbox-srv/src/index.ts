/**
 * JS facade over the SandboxSrv native module: a loopback-only (127.0.0.1) HTTP origin that serves one
 * self-contained HTML document with COOP/COEP headers, giving the hidden build WebView a real secure,
 * cross-origin-isolated origin. WebContainer needs both, and `source={{ html }}` (an opaque origin) cannot
 * provide them - see AGENTS.md rule 40.
 *
 * The document is produced by JS (src/llm/sandbox-doc.ts) and handed over here; the native side never reads
 * files and never proxies network traffic, it only replays this string plus the isolation headers.
 */
import { NativeSandboxSrv } from './NativeSandboxSrv'

export { NativeSandboxSrv }

/** Empty string = the native module is absent (old APK / JS-only reload) or the server failed to start. */
export async function startSandboxServer(document: string): Promise<string> {
  if (!NativeSandboxSrv) return ''
  try {
    const origin = await NativeSandboxSrv.startServer(document)
    return typeof origin === 'string' ? origin : ''
  } catch {
    return ''
  }
}

export async function stopSandboxServer(): Promise<void> {
  if (!NativeSandboxSrv) return
  try {
    await NativeSandboxSrv.stopServer()
  } catch {
    // noop
  }
}