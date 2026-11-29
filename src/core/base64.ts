/**
 * Minimal base64 codec (pure JS, no globals): the build sandbox moves bytes across the WebView bridge, which
 * only carries strings, so every chunk is base64. Hermes' `btoa`/`atob` availability has shifted between RN
 * releases, and a silent absence there would corrupt transfers rather than fail loudly - hence our own.
 * Encode works on byte arrays (0-255); decode returns byte values.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

const LOOKUP: Record<string, number> = (() => {
  const table: Record<string, number> = {}
  for (let i = 0; i < ALPHABET.length; i++) table[ALPHABET[i]] = i
  return table
})()

export function bytesToBase64(bytes: number[] | Uint8Array): string {
  const len = bytes.length
  let out = ""
  let i = 0
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + ALPHABET[n & 63]
  }
  const rest = len - i
  if (rest === 1) {
    const n = bytes[i] << 16
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + "=="
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + "="
  }
  return out
}

/** Tolerant of whitespace/newlines and of a missing pad; returns [] for input that is not base64 at all. */
export function base64ToBytes(input: string): number[] {
  const clean = input.replace(/[\s\r\n]+/g, "").replace(/=+$/, "")
  if (clean.length === 0) return []
  const out: number[] = []
  let buffer = 0
  let bits = 0
  for (let i = 0; i < clean.length; i++) {
    const value = LOOKUP[clean[i]]
    if (value === undefined) return []
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((buffer >> bits) & 0xff)
    }
  }
  return out
}