/**
 * Build sandbox limits (rule 40). Pure constants in their own module so both the page-document generator
 * (`llm/sandbox-doc.ts`, which bakes the chunk size into the in-page script) and the file plumbing
 * (`core/build-sandbox.ts`) can read them without a core -> llm dependency.
 */
export const BUILD_LIMITS = {
  /** `script` argument cap (bytes) - the argument is a command line, the work happens inside the container */
  maxScriptBytes: 8 * 1024,
  /**
   * Chunk payload in BOTH transfer directions (decoded bytes). 256 KB keeps one postMessage well under the
   * bridge's comfortable size while not exploding a 5 MB artifact into thousands of messages.
   */
  chunkBytes: 256 * 1024,
  /** Mount = Project -> container. Excludes .git / node_modules / binaries / big files. */
  mountTotalBytes: 20 * 1024 * 1024,
  mountMaxFiles: 2000,
  mountMaxFileBytes: 2 * 1024 * 1024,
  /** Upload = container -> Project (approval-gated). */
  uploadTotalBytes: 50 * 1024 * 1024,
  uploadMaxFiles: 200,
  /** Build log tail kept for the model (the head is dropped with an explicit marker) */
  logTailBytes: 32 * 1024,
  /** A warm container with nothing pending is reclaimed after this long (keeps node_modules across builds) */
  idleRecycleMs: 10 * 60 * 1000,
  /** No page output for this long = the build is wedged; the runner tears the WebView down */
  stallTimeoutMs: 120 * 1000,
} as const