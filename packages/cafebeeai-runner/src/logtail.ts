/**
 * Bounded tail buffer for process output.
 *
 * The exec SSE stream is NOT trimmed (the app decides what reaches the model and caps it at the last 32 KB), but
 * the runner still needs a tail to explain failures: `exec_timeout` and a failed `before_script` line must carry the
 * useful end of the output. An unbounded string here would let a chatty command exhaust the runner's own heap.
 */
import { LIMITS } from "./protocol.js"

export class LogTail {
  private chunks: string[] = []
  private size = 0

  constructor(private readonly maxBytes: number = LIMITS.logTailBytes) {}

  push(text: string): void {
    if (!text) return
    this.chunks.push(text)
    this.size += Buffer.byteLength(text, "utf8")
    // Drop whole chunks from the front until the tail fits; one oversized chunk is clipped instead of dropped,
    // otherwise a single 40 KB line would empty the buffer.
    while (this.size > this.maxBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift() as string
      this.size -= Buffer.byteLength(dropped, "utf8")
    }
    if (this.size > this.maxBytes && this.chunks.length === 1) {
      const only = this.chunks[0] as string
      const buf = Buffer.from(only, "utf8")
      this.chunks = [buf.subarray(buf.length - this.maxBytes).toString("utf8")]
      this.size = this.maxBytes
    }
  }

  toString(): string {
    return this.chunks.join("")
  }

  get empty(): boolean {
    return this.chunks.length === 0
  }
}