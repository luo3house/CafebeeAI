/**
 * HTTP/HTTPS server: routing, auth, body caps, SSE for `exec` (rule 40).
 *
 * Trust model, repeated here because it is the part people get wrong: with `ssl_enable: 1` this server serves a LEAF
 * certificate signed by the app's CA, and the app pins that CA's public key. Nothing here touches the OS trust store,
 * so a self-signed chain is the normal case, not a workaround. With `ssl_enable: 0` there is no transport security
 * at all - the bearer token and every uploaded byte travel in the clear. The app warns before it will use such an
 * endpoint; this server just reports `tls: false` on `/v1/health` so the mismatch is visible.
 *
 * Two protocol invariants live in this file:
 * 1. **A dropped connection kills the command.** `exec` starts a response watcher; when the socket closes the env
 *    manager is told to kill the process group. That is how the app implements stop/preempt.
 * 2. **Errors are JSON with a code**, never a bare status, so the app can map them to the taxonomy the model sees.
 */
import { createServer as createHttpServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import type { Server as NetServer } from "node:net"
import { readFile } from "node:fs/promises"
import { hostname } from "node:os"
import { timingSafeEqual } from "node:crypto"
import { version as RUNNER_VERSION } from "../package.json"
import { EnvManager } from "./env.js"
import { RunnerError, toRunnerError } from "./errors.js"
import type { RunnerConfig } from "./config.js"
import { extractInto, archiveOf } from "./zip.js"
import { safeJoin } from "./paths.js"
import {
  LIMITS,
  type CreateEnvResponse,
  type DownloadRequest,
  type ErrorResponse,
  type ExecRequest,
  type HealthResponse,
  type ReleaseResponse,
  type UploadResponse,
} from "./protocol.js"

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  })
  res.end(text)
}

function fail(res: ServerResponse, err: unknown): void {
  const runnerError = toRunnerError(err)
  const body: ErrorResponse = { error: { code: runnerError.code, message: runnerError.message } }
  if (res.headersSent) {
    res.end()
    return
  }
  json(res, runnerError.status, body)
}

async function readBody(req: IncomingMessage, cap: number, code: "upload_too_large" | "bad_request"): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    total += buf.byteLength
    if (total > cap) {
      // The code is caller-chosen: an oversized ZIP is `upload_too_large`, an oversized JSON command is a bad request.
      throw new RunnerError(code, `Request body exceeds the ${cap}-byte limit (${total} bytes received before aborting)`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const body = await readBody(req, LIMITS.jsonMaxBytes, "bad_request")
  if (body.byteLength === 0) throw new RunnerError("bad_request", "Request body is empty")
  try {
    return JSON.parse(body.toString("utf8")) as T
  } catch (err) {
    throw new RunnerError("bad_request", `Request body is not valid JSON: ${(err as Error).message}`)
  }
}

function bearerOf(req: IncomingMessage): string {
  const header = req.headers.authorization ?? ""
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? (match[1] as string).trim() : ""
}

/** Constant-time token compare; length differences are handled before the compare (which would throw). */
function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

export interface RunningServer {
  /** Typed as the shared `net.Server` base: this is an HTTP or an HTTPS server depending on `ssl_enable`. */
  server: NetServer
  envs: EnvManager
  close: () => Promise<void>
}

export async function startServer(config: RunnerConfig): Promise<RunningServer> {
  const envs = new EnvManager({
    workspaceRoot: config.workspaceRoot,
    idleTtlMs: config.idleTtlMs,
    maxEnvs: config.maxEnvs,
    beforeScript: config.beforeScript,
  })
  envs.start()

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res, envs, config).catch((err) => fail(res, err))
  }

  // Shared socket/streaming settings. `requestTimeout`/`headersTimeout` are 0 because an exec stream is legitimately
  // silent for minutes while a build runs; the app owns no flow-level timeout (rule 6).
  const socketOptions = {
    requestTimeout: 0,
    headersTimeout: 0,
    keepAliveTimeout: 72_000,
  }

  let server: NetServer
  if (config.sslEnabled && config.sslCrtPath && config.sslKeyPath) {
    const [cert, key] = await Promise.all([readFile(config.sslCrtPath, "utf8"), readFile(config.sslKeyPath, "utf8")])
    server = createHttpsServer(
      {
        cert,
        key,
        // The leaf is signed by an app-owned CA, so accept TLS 1.2+ and let the app decide whether to trust the chain.
        minVersion: "TLSv1.2",
        ...socketOptions,
      },
      handler
    )
  } else {
    server = createHttpServer(socketOptions, handler)
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(config.listenPort, config.listenHost, () => {
      server.off("error", reject)
      resolve()
    })
  })

  return {
    server,
    envs,
    close: async () => {
      await envs.shutdown()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function handle(req: IncomingMessage, res: ServerResponse, envs: EnvManager, config: RunnerConfig): Promise<void> {
  const url = new URL(req.url ?? "/", "https://runner.local")
  const path = url.pathname.replace(/\/+$/, "") || "/"

  // EVERY route requires the bearer token - health included. There is no anonymous liveness route: an unauthenticated
  // health would double as an online token oracle, so the check runs before any route is answered.
  if (!tokenMatches(bearerOf(req), config.token)) {
    throw new RunnerError("auth_failed", "The runner rejected the access token.")
  }

  // Health is the liveness probe (and the token check the human runs from the app's Test connection button). It leaks
  // only the version, the host name and one boolean.
  if (req.method === "GET" && path === "/v1/health") {
    const body: HealthResponse = {
      version: RUNNER_VERSION,
      host: hostname(),
      uptimeSec: envs.uptimeSec,
      tls: config.sslEnabled,
    }
    json(res, 200, body)
    return
  }

  // No request body: an environment is an empty workspace, there is nothing to specify.
  if (req.method === "POST" && path === "/v1/envs") {
    const created = await envs.create()
    const payload: CreateEnvResponse = { env_id: created.id, expires_at: created.expiresAt }
    json(res, 200, payload)
    return
  }

  const route = /^\/v1\/envs\/([A-Za-z0-9_-]+)(?:\/(upload|exec|download|release))?$/.exec(path)
  if (!route) throw new RunnerError("bad_request", `Unknown route: ${req.method} ${path}`)
  const envId = route[1] as string
  const action = route[2]

  if (req.method === "POST" && action === "upload") {
    envs.touch(envId)
    const archive = await readBody(req, LIMITS.uploadMaxBytes, "upload_too_large")
    if (archive.byteLength === 0) throw new RunnerError("bad_request", "Upload body is empty")
    // The target subpath travels as a query parameter (the body is the raw zip, streamed without multipart parsing).
    const targetRel = url.searchParams.get("path") ?? ""
    const dir = safeJoin(envs.envDir(envId), targetRel.trim() || ".")
    const result = await extractInto(archive, dir)
    const payload: UploadResponse = { files: result.files, bytes: result.bytes, expires_at: envs.expiresAtOf(envId) }
    json(res, 200, payload)
    return
  }

  if (req.method === "POST" && action === "exec") {
    envs.touch(envId)
    const body = await readJson<ExecRequest>(req)
    if (typeof body.cmd !== "string" || !body.cmd.trim()) {
      throw new RunnerError("bad_request", 'Missing required field: "cmd"')
    }
    await streamExec(req, res, envs, envId, body.cmd, body.timeout_ms)
    return
  }

  if (req.method === "POST" && action === "download") {
    envs.touch(envId)
    const body = await readJson<DownloadRequest>(req)
    if (typeof body.path !== "string" || !body.path.trim()) {
      throw new RunnerError("bad_request", 'Missing required field: "path"')
    }
    const source = safeJoin(envs.envDir(envId), body.path.trim() || ".")
    const archived = await archiveOf(source)
    res.writeHead(200, {
      "content-type": "application/zip",
      "content-length": archived.zip.byteLength,
      "cache-control": "no-store",
    })
    res.end(archived.zip)
    return
  }

  if (req.method === "POST" && action === "release") {
    await envs.release(envId)
    const payload: ReleaseResponse = { released: true }
    json(res, 200, payload)
    return
  }

  throw new RunnerError("bad_request", `Unknown route: ${req.method} ${path}`)
}

/** SSE transport for one command; closing the connection kills the process group. */
async function streamExec(
  req: IncomingMessage,
  res: ServerResponse,
  envs: EnvManager,
  envId: string,
  cmd: string,
  timeoutMsRaw: unknown
): Promise<void> {
  const timeoutMs =
    typeof timeoutMsRaw === "number" && Number.isFinite(timeoutMsRaw) ? timeoutMsRaw : LIMITS.execDefaultMs

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
    // Belt and braces against any proxy buffering between the phone and this process.
    "x-accel-buffering": "no",
  })

  let closed = false
  const onClose = () => {
    closed = true
  }
  req.on("close", onClose)
  res.on("close", onClose)

  const send = (data: unknown) => {
    if (closed || res.writableEnded) return
    res.write(`data: ${JSON.stringify(data)}\n\n`)
  }

  try {
    const outcome = await envs.exec(envId, cmd, timeoutMs, send, () => closed)
    if (outcome.cancelled) {
      // The connection is already gone in this case; writing is a no-op, but keeping the branch explicit documents
      // that a cancelled run is NOT reported as a failure of the command.
      send({ t: "error", code: "exec_cancelled", message: "The connection was closed; the command was terminated." })
      return
    }
    if (outcome.timedOut) {
      send({
        t: "error",
        code: "exec_timeout",
        message: `The command was stopped after ${Math.round(timeoutMs / 1000)}s.` + (outcome.tail ? `\n${outcome.tail}` : ""),
        expires_at: outcome.expiresAt,
      })
      return
    }
    send({ t: "exit", code: outcome.exitCode, expires_at: outcome.expiresAt })
  } catch (err) {
    const runnerError = toRunnerError(err)
    let expiresAt: string | undefined
    try {
      expiresAt = envs.expiresAtOf(envId)
    } catch {
      // The env is gone: the error frame simply carries no expiry hint.
    }
    send({ t: "error", code: runnerError.code, message: runnerError.message, ...(expiresAt ? { expires_at: expiresAt } : {}) })
  } finally {
    req.off("close", onClose)
    res.off("close", onClose)
    if (!res.writableEnded) res.end()
  }
}