/**
 * Runner HTTP client (rule 40): health / env create / upload / exec / download / release.
 *
 * Everything rides `runnerRequest` from `react-native-runner-http`, one transport for both schemes:
 *  - `https://` -> the native client pins the app-owned CA (an unconfigured CA is a hard failure, never a fallback to
 *    the system trust store);
 *  - `http://`  -> the same transport with no pinning, i.e. no transport security at all. The app warns before such
 *    an endpoint is saved; this layer just does not pretend otherwise.
 *
 * Design rules this file follows:
 *  - **Never throw for a protocol-level problem.** Every call returns a `RunnerResult` envelope whose `error` string is
 *    already model-facing (rule 14), so a tool executor never has to translate.
 *  - **The request owns the timeout, the flow owns nothing** (rule 6): `exec` passes its clamped timeout to the runner
 *    and has no watchdog of its own. Abort closes the socket, and the runner kills that command's process group.
 *  - **No JS memory for file payloads**: uploads come from a staged zip path, downloads land in a cache path.
 */
import { zipSync } from "fflate"
import ReactNativeBlobUtil from "react-native-blob-util"
import { runnerRequest } from "react-native-runner-http"
import { ensureDir, exists, isDirectory, joinPath, listDir, readU8, statOf, unlink, unlinkRecursive, writeU8 } from "./fs"
import { projectRoot } from "./projects"
import { sweepShareCache } from "./import-export"
import { RESERVED_SEGMENTS, normalizeRelativePath } from "./paths"
import { kRunnerCaStore } from "./runner-ca"
import { isSecureUrl, kRunnerRegistry, type RunnerRecord } from "./runners"
import { bytesToBase64, pemToBytes } from "./runner-tls"
import {
  RUNNER_LIMITS,
  RunnerSseReader,
  decodeExecChunk,
  tailOutput,
  type RunnerErrorCode,
  type RunnerExecEvent,
  type RunnerHealth,
  type RunnerResult,
} from "./runner-protocol"

const CACHE_SUBDIR = "exports"

/* ------------------------------------------------------------------ plumbing */

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`
}

/**
 * The transport's trust anchor, decided by the URL scheme.
 *
 * https -> the CA's DER bytes (base64), or a hard failure if no CA exists yet. There is deliberately no system-store
 * fallback: a runner certificate is signed by our own CA, so "unpinned https" is not a usable state.
 *
 * http  -> `caDer` undefined: no pinning, and nothing to pin.
 *
 * A discriminated union rather than `RunnerResult<string | undefined>`: the failure branch is generic-free, so every
 * call site can return it into its own `RunnerResult<T>` without a cast.
 */
type CaDecision = { ok: true; caDer: string | undefined } | { ok: false; code: RunnerErrorCode; error: string }

function caDerFor(baseUrl: string): CaDecision {
  if (!isSecureUrl(baseUrl)) return { ok: true, caDer: undefined }
  const ca = kRunnerCaStore().getCa()
  if (!ca) {
    return {
      ok: false,
      code: "tls_untrusted",
      error:
        "tls_untrusted: No runner CA exists in this app, so the runner's certificate cannot be verified. " +
        "Generate one in Settings > Remote Runner > Runner CA, or use an http:// endpoint (not encrypted).",
    }
  }
  try {
    return { ok: true, caDer: bytesToBase64(pemToBytes(ca.certPem, "CERTIFICATE")) }
  } catch (err: any) {
    return { ok: false, code: "tls_untrusted", error: `tls_untrusted: The stored runner CA is unusable: ${String(err?.message ?? err)}` }
  }
}

/** Map a transport failure onto the shared taxonomy with an actionable en-US sentence. */
function transportFailure(code: string | undefined, message: string | undefined): RunnerResult<never> {
  const token = (code ?? "net_unreachable") as RunnerErrorCode
  if (token === "exec_cancelled") {
    return { ok: false, code: "exec_cancelled", cancelled: true, error: `user_cancelled: ${message ?? "The command was terminated."}` }
  }
  if (token === "tls_untrusted") {
    return {
      ok: false,
      code: "tls_untrusted",
      error:
        "tls_untrusted: The runner's certificate is not signed by this app's CA. " +
        "Re-issue the leaf certificate for that address and paste it into the runner host.",
    }
  }
  return {
    ok: false,
    code: token,
    error: `${token}: ${message ?? "Could not reach the runner."}`,
  }
}

/** Parse a runner JSON error body (`{ error: { code, message } }`) or fall back to the HTTP status. */
function bodyError(status: number, text: string): RunnerResult<never> {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } }
    const code = (parsed?.error?.code ?? "") as RunnerErrorCode
    const message = parsed?.error?.message
    if (message) return { ok: false, code: code || "internal", error: `${code || "internal"}: ${message}` }
  } catch {
    // not JSON
  }
  if (status === 401 || status === 403) {
    return { ok: false, code: "auth_failed", error: "auth_failed: The runner rejected the access token." }
  }
  return { ok: false, code: "internal", error: `The runner returned HTTP ${status}.` }
}

/** Cache staging directory per operation, swept first like every cache-write entry point (rule 19). */
export async function stageRunnerDir(tag: string): Promise<string> {
  await sweepShareCache()
  const dir = joinPath(ReactNativeBlobUtil.fs.dirs.CacheDir, CACHE_SUBDIR, `runner_${tag}_${Date.now()}`)
  await ensureDir(dir)
  return dir
}

export function runnerCachePath(dir: string, name: string): string {
  return joinPath(dir, name)
}

/* ------------------------------------------------------------------ zip packing (Project -> file) */

interface PackPlan {
  ok: boolean
  error?: string
  files: { projectPath: string; bytes: number }[]
  totalBytes: number
  zipPath?: string
}

/**
 * Zip a Project file or directory into a cache file for upload.
 *
 * Caps mirror the runner's (20 MB / 2000 files) and are enforced HERE as well: failing on the phone is faster and
 * gives a better message than a 20 MB upload that the server rejects. `.git` is skipped (RESERVED_SEGMENTS) and known
 * binaries are included as-is - the runner only stores bytes, it never parses them.
 */
export async function packProjectPath(projectId: string, relPath: string): Promise<PackPlan> {
  const root = projectRoot(projectId)
  // normalizeRelativePath clamps `..` at the root - a raw join would let `project_path: "../.."` walk OUT of the
  // Project (rule 3 locks every file tool to the Project directory).
  const clean = normalizeRelativePath(relPath.replace(/^\.\/+/, "").replace(/\/+$/, ""))
  if (clean.split("/").some((seg) => RESERVED_SEGMENTS.has(seg))) {
    return { ok: false, error: `Path is reserved and cannot be uploaded: ${relPath}`, files: [], totalBytes: 0 }
  }
  const abs = clean ? joinPath(root, clean) : root
  if (!(await exists(abs))) {
    return { ok: false, error: `Path not found in the Project: ${relPath}`, files: [], totalBytes: 0 }
  }

  const records: Record<string, Uint8Array> = {}
  const files: { projectPath: string; bytes: number }[] = []
  let total = 0

  const addFile = async (fullPath: string, archiveName: string, projectPath: string) => {
    if (files.length >= RUNNER_LIMITS.uploadMaxFiles) {
      throw new Error(`Too many files (limit ${RUNNER_LIMITS.uploadMaxFiles}); upload a subdirectory instead.`)
    }
    const st = await statOf(fullPath)
    const size = Number(st?.size ?? 0)
    total += size
    if (total > RUNNER_LIMITS.uploadMaxBytes) {
      throw new Error(
        `Upload exceeds the ${Math.round(RUNNER_LIMITS.uploadMaxBytes / (1024 * 1024))} MB limit; upload a subdirectory instead.`
      )
    }
    // Bounded windows (rule 40): a whole-file number[] bridge OOM'd on tens of MB (same crash class as the
    // download side); readU8/writeU8 keep every bridge call at ~64 KB.
    records[archiveName] = await readU8(fullPath)
    files.push({ projectPath, bytes: size })
  }

  const walk = async (dir: string, archivePrefix: string, projectPrefix: string) => {
    for (const name of await listDir(dir)) {
      if (RESERVED_SEGMENTS.has(name)) continue
      const full = joinPath(dir, name)
      const archiveName = archivePrefix ? `${archivePrefix}/${name}` : name
      const projectPath = projectPrefix ? `${projectPrefix}/${name}` : name
      if (await isDirectory(full)) await walk(full, archiveName, projectPath)
      else await addFile(full, archiveName, projectPath)
    }
  }

  try {
    if (await isDirectory(abs)) {
      await walk(abs, "", clean)
    } else {
      const name = clean.split("/").pop() ?? "file"
      await addFile(abs, name, clean)
    }
  } catch (err: any) {
    return { ok: false, error: String(err?.message ?? err), files: [], totalBytes: 0 }
  }

  if (files.length === 0) return { ok: false, error: `Nothing to upload at ${relPath}`, files: [], totalBytes: 0 }

  const zipped = zipSync(records, { level: 6 })
  const dir = await stageRunnerDir("up")
  const zipPath = joinPath(dir, "upload.zip")
  await writeU8(zipPath, zipped)
  return { ok: true, files, totalBytes: total, zipPath }
}

/* ------------------------------------------------------------------ transport calls */

/**
 * `/v1/health`. There is no protocol-version gate any more: `version` is reported as a fact, and a mismatch between
 * it and `tls` and the URL scheme is something the UI surfaces rather than fails on. The route is authenticated, so a
 * missing/wrong token surfaces here as `auth_failed` - the app always sends the token it holds (or the form typed).
 */
export async function runnerHealth(
  runner: RunnerRecord,
  overrides?: { baseUrl?: string; token?: string },
  signal?: AbortSignal
): Promise<RunnerResult<RunnerHealth>> {
  const baseUrl = overrides?.baseUrl ?? runner.baseUrl
  const ca = caDerFor(baseUrl)
  if (!ca.ok) return { ok: false, code: ca.code, error: ca.error }
  const token = overrides?.token?.trim() || (await kRunnerRegistry().tokenOf(runner.id))
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`

  let text = ""
  const res = await runnerRequest(
    { method: "GET", url: joinUrl(baseUrl, "/v1/health"), caDer: ca.caDer, headers, onText: (c) => (text += c) },
    signal
  )
  if (res.errorCode) return transportFailure(res.errorCode, res.errorMessage)
  if (res.status < 200 || res.status >= 300) return bodyError(res.status, text)
  try {
    const raw = JSON.parse(text) as Partial<RunnerHealth>
    return {
      ok: true,
      value: {
        version: typeof raw.version === "string" ? raw.version : "",
        host: typeof raw.host === "string" ? raw.host : "",
        uptimeSec: typeof raw.uptimeSec === "number" ? raw.uptimeSec : 0,
        tls: raw.tls === true,
      },
    }
  } catch {
    return { ok: false, code: "internal", error: "The runner's health response is not valid JSON." }
  }
}

/**
 * Liveness probe with a hard 5s cap - the shared "is this runner active right now" check (rule 40). A dead LAN IP
 * would otherwise hold the caller for the 30s connect timeout, and the underlying request is cancelled outright on
 * timeout (runnerRequest maps signal abort to the native Call.cancel, no dangling socket). Used only on the
 * model-facing listing paths (`list_runners`, and the failure messages that must name reachable candidates).
 */
export const RUNNER_PROBE_TIMEOUT_MS = 5000

export async function probeRunnerHealth(
  runner: RunnerRecord,
  signal?: AbortSignal
): Promise<RunnerResult<RunnerHealth>> {
  const ac = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort()
  }, RUNNER_PROBE_TIMEOUT_MS)
  const onAbort = () => ac.abort()
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const health = await runnerHealth(runner, undefined, ac.signal)
    return timedOut ? { ok: false, code: "net_unreachable", error: "probe timed out after 5s" } : health
  } catch {
    return { ok: false, code: "net_unreachable", error: timedOut ? "probe timed out after 5s" : "Unreachable" }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

/** Bearer token for this endpoint, read from EncryptedStorage per call (rule 29: never cached in a module). */
function kRunnerRegistryToken(runnerId: string): Promise<string | null> {
  return kRunnerRegistry().tokenOf(runnerId)
}

/** `/v1/envs` takes no body: an environment is an empty workspace. */
export async function runnerCreateEnv(runner: RunnerRecord, signal?: AbortSignal): Promise<RunnerResult<{ envId: string }>> {
  const ca = caDerFor(runner.baseUrl)
  if (!ca.ok) return { ok: false, code: ca.code, error: ca.error }
  const token = await kRunnerRegistryToken(runner.id)

  let text = ""
  const res = await runnerRequest(
    {
      method: "POST",
      url: joinUrl(runner.baseUrl, "/v1/envs"),
      caDer: ca.caDer,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: "{}",
      onText: (c) => (text += c),
    },
    signal
  )
  if (res.errorCode) return transportFailure(res.errorCode, res.errorMessage)
  if (res.status < 200 || res.status >= 300) return bodyError(res.status, text)
  try {
    const parsed = JSON.parse(text) as { env_id?: string }
    if (!parsed.env_id) return { ok: false, code: "internal", error: "The runner created an environment but returned no id." }
    return { ok: true, value: { envId: parsed.env_id } }
  } catch {
    return { ok: false, code: "internal", error: "The runner's response is not valid JSON." }
  }
}

export async function runnerUploadZip(
  runner: RunnerRecord,
  envId: string,
  zipPath: string,
  runnerPath: string,
  signal?: AbortSignal
): Promise<RunnerResult<{ files: number; bytes: number }>> {
  const ca = caDerFor(runner.baseUrl)
  if (!ca.ok) return { ok: false, code: ca.code, error: ca.error }
  const token = await kRunnerRegistryToken(runner.id)

  let text = ""
  const query = runnerPath ? `?path=${encodeURIComponent(runnerPath)}` : ""
  const res = await runnerRequest(
    {
      method: "POST",
      url: joinUrl(runner.baseUrl, `/v1/envs/${envId}/upload${query}`),
      caDer: ca.caDer,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/zip",
      },
      // Streamed natively from the file: a 20 MB zip never occupies JS heap.
      bodyPath: zipPath,
      onText: (c) => (text += c),
    },
    signal
  )
  if (res.errorCode) return transportFailure(res.errorCode, res.errorMessage)
  if (res.status < 200 || res.status >= 300) return bodyError(res.status, text)
  try {
    const parsed = JSON.parse(text) as { files?: number; bytes?: number }
    return { ok: true, value: { files: Number(parsed.files ?? 0), bytes: Number(parsed.bytes ?? 0) } }
  } catch {
    return { ok: true, value: { files: 0, bytes: 0 } }
  }
}

/**
 * Run a command, streaming SSE output. Resolves once the stream ends.
 *
 * No timeout of our own: the runner enforces `timeout_ms` (clamped to [10s, 1800s]) and reports `exec_timeout`.
 * Aborting `signal` cancels the HTTP call, which closes the socket -> the runner kills the process group.
 */
export async function runnerExec(
  runner: RunnerRecord,
  envId: string,
  cmd: string,
  timeoutMs: number,
  onOutput: (text: string) => void,
  signal?: AbortSignal
): Promise<RunnerResult<{ exitCode: number; output: string }>> {
  const ca = caDerFor(runner.baseUrl)
  if (!ca.ok) return { ok: false, code: ca.code, error: ca.error }
  const token = await kRunnerRegistryToken(runner.id)

  let output = ""
  let exitCode: number | null = null
  let streamError: { code: RunnerErrorCode; message: string } | null = null

  const reader = new RunnerSseReader((event: RunnerExecEvent) => {
    if (event.t === "stdout" || event.t === "stderr") {
      const text = decodeExecChunk(event.b64)
      if (!text) return
      output += text
      onOutput(text)
      return
    }
    if (event.t === "exit") {
      exitCode = typeof event.code === "number" ? event.code : 0
      return
    }
    if (event.t === "error") {
      streamError = { code: event.code, message: event.message }
    }
  })

  const clamped = Math.min(Math.max(Math.round(timeoutMs), RUNNER_LIMITS.execMinMs), RUNNER_LIMITS.execMaxMs)
  const res = await runnerRequest(
    {
      method: "POST",
      url: joinUrl(runner.baseUrl, `/v1/envs/${envId}/exec`),
      caDer: ca.caDer,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: JSON.stringify({ cmd, timeout_ms: clamped }),
      onText: (chunk) => reader.feed(chunk),
    },
    signal
  )

  if (res.errorCode) {
    const failed = transportFailure(res.errorCode, res.errorMessage)
    return { ...failed, value: undefined } as RunnerResult<{ exitCode: number; output: string }>
  }

  const failure = streamError as { code: RunnerErrorCode; message: string } | null
  if (failure) {
    if (failure.code === "exec_cancelled") {
      return {
        ok: false,
        cancelled: true,
        code: "exec_cancelled",
        error: `user_cancelled: ${failure.message}`,
        value: { exitCode: 130, output: tailOutput(output) },
      }
    }
    return {
      ok: false,
      code: failure.code,
      error: `${failure.code}: ${failure.message}`,
      value: { exitCode: 124, output: tailOutput(output) },
    }
  }

  if (res.status < 200 || res.status >= 300) {
    return { ...bodyError(res.status, ""), value: { exitCode: 1, output: tailOutput(output) } } as RunnerResult<{
      exitCode: number
      output: string
    }>
  }

  return {
    ok: true,
    value: { exitCode: exitCode ?? 0, output: tailOutput(output) },
  }
}

/** Download a runner path as a zip into the cache staging directory (needs approval before it enters the Project). */
export async function runnerDownloadZip(
  runner: RunnerRecord,
  envId: string,
  runnerPath: string,
  signal?: AbortSignal
): Promise<RunnerResult<{ zipPath: string; status: number }>> {
  const ca = caDerFor(runner.baseUrl)
  if (!ca.ok) return { ok: false, code: ca.code, error: ca.error }
  const token = await kRunnerRegistryToken(runner.id)

  const dir = await stageRunnerDir("down")
  const zipPath = joinPath(dir, "download.zip")
  const res = await runnerRequest(
    {
      method: "POST",
      url: joinUrl(runner.baseUrl, `/v1/envs/${envId}/download`),
      caDer: ca.caDer,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: JSON.stringify({ path: runnerPath }),
      // Native sink: the archive never passes through JS.
      responsePath: zipPath,
    },
    signal
  )
  if (res.errorCode) return transportFailure(res.errorCode, res.errorMessage)
  if (res.status < 200 || res.status >= 300) {
    await unlink(zipPath).catch(() => undefined)
    return bodyError(res.status, "")
  }
  const st = await statOf(zipPath)
  const bytes = Number(st?.size ?? 0)
  if (bytes <= 0) {
    await unlink(zipPath).catch(() => undefined)
    return { ok: false, code: "internal", error: "The runner returned an empty archive." }
  }
  if (bytes > RUNNER_LIMITS.downloadMaxBytes) {
    await unlink(zipPath).catch(() => undefined)
    return {
      ok: false,
      code: "download_too_large",
      error: `download_too_large: The archive is ${Math.round(bytes / (1024 * 1024))} MB, over the ${Math.round(
        RUNNER_LIMITS.downloadMaxBytes / (1024 * 1024)
      )} MB limit.`,
    }
  }
  return { ok: true, value: { zipPath, status: res.status } }
}

/** Release is idempotent server-side; a missing env is success, so this never blocks conversation cleanup. */
export async function runnerRelease(
  runner: RunnerRecord,
  envId: string,
  signal?: AbortSignal
): Promise<RunnerResult<{ released: boolean }>> {
  const ca = caDerFor(runner.baseUrl)
  if (!ca.ok) return { ok: false, code: ca.code, error: ca.error }
  const token = await kRunnerRegistryToken(runner.id)
  let text = ""
  const res = await runnerRequest(
    {
      method: "POST",
      url: joinUrl(runner.baseUrl, `/v1/envs/${envId}/release`),
      caDer: ca.caDer,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: "{}",
      onText: (c) => (text += c),
    },
    signal
  )
  if (res.errorCode) return transportFailure(res.errorCode, res.errorMessage)
  if (res.status < 200 || res.status >= 300) return bodyError(res.status, text)
  return { ok: true, value: { released: true } }
}

/** Remove a staging directory after the operation settled either way (never leave zips in the cache). */
export async function dropRunnerStaging(dir: string): Promise<void> {
  if (!dir) return
  await unlinkRecursive(dir).catch(() => undefined)
}