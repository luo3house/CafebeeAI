/**
 * Small formatting helpers shared across the tool layer and UI tool cards.
 * These used to live in `llm/form-doc.ts`; they are generic (not form-specific), so they moved here when
 * show_form and its HTML pipeline were removed (2026-11-28).
 */

/** UTF-8 byte length of a JS string (Hermes has no TextEncoder; hand-rolled like core/runner-tls.ts). */
export function utf8ByteLength(s: string): number {
  let bytes = 0
  for (let i = 0; i < s.length; i++) {
    const code = s.codePointAt(i)
    if (code === undefined) break
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code < 0x10000) bytes += 3
    else {
      bytes += 4
      i++ // surrogate pair consumed one extra code unit
    }
  }
  return bytes
}

/** Human-readable byte size (B / KB / MB) for tool-card indicators and tool error copy. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  return `${(n / (1024 * 1024)).toFixed(1)}MB`
}
