/**
 * runnerflow: the remote runner's conversation-scoped runtime state (rule 40).
 *
 * Scope is `(projectId, convId)` - the same boundary as `toolflow`/`formflow`, so parallel conversations never share or
 * cancel each other's environments. The MODEL never sees environment ids: it names a runner by registry id (or asks
 * `list_runners`), this module resolves it, creates the environment on first use, and keeps the id here.
 *
 * Why no `*_release` tool: destruction is an infrastructure concern, not a modelling one. Environments die on the
 * runner's idle TTL, on an explicit UI reset, or when the conversation/project is deleted. A tool for it would be one
 * more thing the model can forget - and forgetting it leaks a machine.
 *
 * `env_gone` self-healing: the runner may reap an environment between two tool calls (idle TTL). Rather than surfacing
 * a dead end, the last successful upload manifest is replayed from the Project - the workspace is rebuilt and the tool
 * call continues, with the model told what happened. A replay that cannot read the Project is a REAL error: silently
 * continuing would run a build against missing sources.
 *
 * There is deliberately NO heartbeat any more. The old one only updated `lastUsedAt` locally and never sent a request,
 * so it could not stop the runner's reaper anyway; `env_gone` + manifest replay is the honest mechanism, and with no
 * prescript to re-run, rebuilding an environment is cheap.
 */
import { proxy } from "valtio"
import type { ChatMessage, RunnerRef } from "../core/chats"
import { kRunnerRegistry, type RunnerRecord } from "../core/runners"
import {
  dropRunnerStaging,
  packProjectPath,
  probeRunnerHealth,
  runnerCreateEnv,
  runnerDownloadZip,
  runnerExec,
  runnerRelease,
  runnerUploadZip,
} from "../core/runner-client"
import { RUNNER_LIMITS, type RunnerErrorCode, type RunnerResult } from "../core/runner-protocol"

export interface UploadManifestEntry {
  /** Project-relative source path (file or directory) */
  projectPath: string
  /** Destination path inside the runner workspace */
  runnerPath: string
  files: { projectPath: string; bytes: number }[]
}

interface EnvEntry {
  envId: string
  runnerId: string
  /** Replayed on `env_gone`, in upload order (later entries overwrite earlier ones) */
  manifest: UploadManifestEntry[]
  createdAt: number
  lastUsedAt: number
}

/** Reactive surface for the UI (a "Reset environment" action and, later, a status line). */
export const runnerflow = proxy<{
  /** `${projectId}:${convId}` -> env id, display only (the raw map holds the manifest) */
  active: Record<string, string>
}>({ active: {} })

const envs = new Map<string, EnvEntry>()
const chains = new Map<string, Promise<unknown>>()

function keyOf(projectId: string, convId: string): string {
  return `${projectId}:${convId}`
}

/** Serialize all runner work for one conversation: upload/exec against the same env must not interleave. */
function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve()
  const run = prev.then(task, task)
  chains.set(
    key,
    run.catch(() => undefined)
  )
  return run
}

function publish(key: string): void {
  const entry = envs.get(key)
  if (entry) runnerflow.active[key] = entry.envId
  else delete runnerflow.active[key]
}

/* ------------------------------------------------------------------ runner resolution */

export interface ResolveRunnerResult {
  ok: boolean
  runner?: RunnerRecord
  error?: string
  code?: RunnerErrorCode
}

/**
 * The single "nothing is reachable" line (rule 40): every model-facing failure path collapses to it when zero
 * runners answer health - names and counts are deliberately absent (a dead machine is never a candidate).
 */
export const NO_ACTIVE_RUNNER_ERROR =
  "No active runner is reachable right now. Check that the runner machine is running and reachable, then retry."

const MISSING_RUNNER_ID_ERROR = "Missing required argument: runner_id. Call list_runners, then pass runner_id."

/**
 * Registry id -> runner, app-side. Exact id first, then a unique prefix (a model copying a 32-character id
 * occasionally truncates one); a missing/empty id is a HARD error - `runner_id` is required on every runner_* tool
 * and there is no "the only one" fallback. Ambiguity is reported, never guessed. There is no tag routing any more:
 * tags are descriptive metadata the model reads and judges for itself.
 *
 * Failure messages name REACHABLE candidates only (rule 40): matching stays health-blind and synchronous, and only
 * the error path probes liveness (5s cap per runner, parallel) so an inactive machine never appears as a choice.
 */
export async function resolveRunner(runnerId: string, signal?: AbortSignal): Promise<ResolveRunnerResult> {
  const registry = kRunnerRegistry()
  if (!registry.isUsable()) {
    return {
      ok: false,
      code: "net_unreachable",
      error: "No runner is configured. Add one in Settings > Remote Runner > Runner Management.",
    }
  }
  const found = registry.resolve(runnerId)
  if (found.ok) return { ok: true, runner: found.runner }

  const probes = await Promise.all(
    registry.list().map(async (item) => ({ item, health: await probeRunnerHealth(item, signal) }))
  )
  const active = probes.filter((p) => p.health.ok).map((p) => p.item)
  if (!active.length) return { ok: false, code: "net_unreachable", error: NO_ACTIVE_RUNNER_ERROR }

  const names = (rs: RunnerRecord[]) => rs.map((r) => `${r.name} (${r.id})`).join(", ")
  if (found.reason === "missing_id") {
    return { ok: false, code: "bad_request", error: MISSING_RUNNER_ID_ERROR }
  }
  if (found.reason === "unknown_id") {
    return {
      ok: false,
      code: "runner_missing",
      error: `Unknown runner id "${found.needle}". Call list_runners for the current list. Active runners: ${names(active)}`,
    }
  }
  // Ambiguous: only the PREFIX matches are candidates, and only the reachable ones are named.
  const matchIds = new Set(found.candidates.map((r) => r.id))
  const matchingActive = active.filter((r) => matchIds.has(r.id))
  return {
    ok: false,
    code: "runner_missing",
    error:
      `runner_id "${found.needle}" is ambiguous. Reachable candidates: ` +
      `${matchingActive.length ? names(matchingActive) : "none"} ` +
      `(${matchingActive.length} of ${found.candidates.length} matching runners are reachable)`,
  }
}

/* ------------------------------------------------------------------ env lifecycle */

/** Drop the local record without calling the runner (used when the env is already known gone). */
function forget(key: string): void {
  envs.delete(key)
  publish(key)
}

/**
 * Ensure an environment exists on `runner`, creating it if needed.
 *
 * When the bound runner changed (the model picked a different endpoint mid-conversation), the OLD environment is
 * released first - otherwise it would linger on that machine until its idle TTL. That release is fire-and-forget and
 * swallows errors: the old host may be offline, and that must not block the new one.
 */
async function ensureEnv(
  projectId: string,
  convId: string,
  runner: RunnerRecord,
  signal?: AbortSignal
): Promise<RunnerResult<EnvEntry>> {
  const key = keyOf(projectId, convId)
  const existing = envs.get(key)
  if (existing && existing.runnerId === runner.id) {
    existing.lastUsedAt = Date.now()
    return { ok: true, value: existing }
  }
  if (existing) {
    const previousRunnerId = existing.runnerId
    const previousEnvId = existing.envId
    forget(key)
    void releaseOnRunner(previousRunnerId, previousEnvId)
  }

  const created = await runnerCreateEnv(runner, signal)
  if (!created.ok || !created.value) {
    return { ok: false, code: created.code, error: created.error }
  }
  const entry: EnvEntry = {
    envId: created.value.envId,
    runnerId: runner.id,
    manifest: [],
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  }
  envs.set(key, entry)
  publish(key)
  return { ok: true, value: entry }
}

/** Release an environment on a runner that may no longer exist or be reachable. Never throws. */
function releaseOnRunner(runnerId: string, envId: string): Promise<void> {
  const runner = kRunnerRegistry().get(runnerId)
  if (!runner) return Promise.resolve()
  return runnerRelease(runner, envId).then(
    () => undefined,
    () => undefined
  )
}

/** Re-create the env and re-push everything previously uploaded, in order. */
async function replay(
  projectId: string,
  convId: string,
  runner: RunnerRecord,
  signal?: AbortSignal
): Promise<RunnerResult<{ reuploaded: number }>> {
  const key = keyOf(projectId, convId)
  const previous = envs.get(key)
  const manifest = previous ? [...previous.manifest] : []
  forget(key)

  const created = await ensureEnv(projectId, convId, runner, signal)
  if (!created.ok || !created.value) return { ok: false, code: created.code, error: created.error }

  let reuploaded = 0
  for (const entry of manifest) {
    const packed = await packProjectPath(projectId, entry.projectPath)
    if (!packed.ok || !packed.zipPath) {
      return {
        ok: false,
        code: "internal",
        error: `The environment was recreated but "${entry.projectPath}" could not be re-uploaded: ${packed.error ?? "unknown error"}. Re-upload it explicitly.`,
      }
    }
    const uploaded = await runnerUploadZip(runner, created.value.envId, packed.zipPath, entry.runnerPath, signal)
    await dropRunnerStaging(packed.zipPath.slice(0, packed.zipPath.lastIndexOf("/")))
    if (!uploaded.ok) {
      return {
        ok: false,
        code: uploaded.code,
        error: `The environment was recreated but "${entry.projectPath}" failed to upload: ${uploaded.error}`,
      }
    }
    reuploaded++
  }
  return { ok: true, value: { reuploaded } }
}

/* ------------------------------------------------------------------ public operations */

export interface RunnerUploadOutcome {
  ok: boolean
  error?: string
  code?: RunnerErrorCode
  cancelled?: boolean
  files?: number
  bytes?: number
  /** Non-null when the env had to be rebuilt before the upload landed */
  note?: string
}

/** Zip a Project path locally first: the human approves the file list, and packing also validates the caps. */
export async function prepareUpload(projectId: string, projectPath: string) {
  return packProjectPath(projectId, projectPath)
}

/**
 * Push a pre-packed zip. Called AFTER approval (the frozen snapshot rule applies to the file list the human saw).
 */
export function runUpload(
  projectId: string,
  convId: string,
  runner: RunnerRecord,
  projectPath: string,
  runnerPath: string,
  zipPath: string,
  files: { projectPath: string; bytes: number }[],
  signal?: AbortSignal
): Promise<RunnerUploadOutcome> {
  const key = keyOf(projectId, convId)
  return enqueue(key, async () => {
    const ensured = await ensureEnv(projectId, convId, runner, signal)
    if (!ensured.ok || !ensured.value) {
      await dropRunnerStaging(zipPath.slice(0, zipPath.lastIndexOf("/")))
      return { ok: false, code: ensured.code, error: ensured.error }
    }
    let env = ensured.value
    let note: string | undefined

    let uploaded = await runnerUploadZip(runner, env.envId, zipPath, runnerPath, signal)
    if (!uploaded.ok && uploaded.code === "env_gone") {
      // The runner reaped it between calls: rebuild and replay, then retry this upload once.
      const restored = await replay(projectId, convId, runner, signal)
      if (!restored.ok) {
        await dropRunnerStaging(zipPath.slice(0, zipPath.lastIndexOf("/")))
        return { ok: false, code: restored.code, error: restored.error }
      }
      note = `Environment was recreated; ${restored.value?.reuploaded ?? 0} files re-uploaded.`
      const again = envs.get(key)
      if (!again) {
        await dropRunnerStaging(zipPath.slice(0, zipPath.lastIndexOf("/")))
        return { ok: false, code: "internal", error: "The rebuilt environment is missing from the local registry." }
      }
      env = again
      uploaded = await runnerUploadZip(runner, env.envId, zipPath, runnerPath, signal)
    }
    await dropRunnerStaging(zipPath.slice(0, zipPath.lastIndexOf("/")))
    if (!uploaded.ok) return { ok: false, code: uploaded.code, error: uploaded.error }

    // Record the manifest for future replays (a re-upload of the same runnerPath replaces its entry).
    env.manifest = env.manifest.filter((m) => m.runnerPath !== runnerPath)
    env.manifest.push({ projectPath, runnerPath, files })
    env.lastUsedAt = Date.now()

    return { ok: true, files: uploaded.value?.files ?? files.length, bytes: uploaded.value?.bytes, note }
  })
}

export interface RunnerExecOutcome {
  ok: boolean
  error?: string
  code?: RunnerErrorCode
  cancelled?: boolean
  exitCode?: number
  output?: string
  note?: string
}

export function runExec(
  projectId: string,
  convId: string,
  runner: RunnerRecord,
  cmd: string,
  timeoutMs: number,
  onOutput: (text: string) => void,
  signal?: AbortSignal
): Promise<RunnerExecOutcome> {
  const key = keyOf(projectId, convId)
  return enqueue(key, async () => {
    const ensured = await ensureEnv(projectId, convId, runner, signal)
    if (!ensured.ok || !ensured.value) return { ok: false, code: ensured.code, error: ensured.error }

    let result = await runnerExec(runner, ensured.value.envId, cmd, timeoutMs, onOutput, signal)
    if (!result.ok && result.code === "env_gone" && !result.cancelled) {
      const restored = await replay(projectId, convId, runner, signal)
      if (!restored.ok) return { ok: false, code: restored.code, error: restored.error }
      const again = envs.get(key)
      if (!again) return { ok: false, code: "internal", error: "The rebuilt environment is missing from the local registry." }
      result = await runnerExec(runner, again.envId, cmd, timeoutMs, onOutput, signal)
      if (!result.ok && !result.cancelled) {
        return { ok: false, code: result.code, error: result.error, exitCode: result.value?.exitCode, output: result.value?.output }
      }
      const env = again
      env.lastUsedAt = Date.now()
      return {
        ok: true,
        exitCode: result.value?.exitCode ?? 0,
        output: result.value?.output ?? "",
        note: `Environment was recreated; ${restored.value?.reuploaded ?? 0} files re-uploaded.`,
      }
    }
    if (!result.ok && !result.cancelled) {
      return { ok: false, code: result.code, error: result.error, exitCode: result.value?.exitCode, output: result.value?.output }
    }
    if (result.cancelled) {
      return { ok: false, cancelled: true, code: "exec_cancelled", error: result.error, output: result.value?.output }
    }
    const env = envs.get(key)
    if (env) env.lastUsedAt = Date.now()
    return { ok: true, exitCode: result.value?.exitCode ?? 0, output: result.value?.output ?? "" }
  })
}

export interface RunnerDownloadOutcome {
  ok: boolean
  error?: string
  code?: RunnerErrorCode
  cancelled?: boolean
  zipPath?: string
  note?: string
}

/** Fetch a runner path as a zip into cache staging; the tool layer commits it after approval. */
export function runDownload(
  projectId: string,
  convId: string,
  runner: RunnerRecord,
  runnerPath: string,
  signal?: AbortSignal
): Promise<RunnerDownloadOutcome> {
  const key = keyOf(projectId, convId)
  return enqueue(key, async () => {
    const ensured = await ensureEnv(projectId, convId, runner, signal)
    if (!ensured.ok || !ensured.value) return { ok: false, code: ensured.code, error: ensured.error }

    let result = await runnerDownloadZip(runner, ensured.value.envId, runnerPath, signal)
    if (!result.ok && result.code === "env_gone") {
      const restored = await replay(projectId, convId, runner, signal)
      if (!restored.ok) return { ok: false, code: restored.code, error: restored.error }
      const again = envs.get(key)
      if (!again) return { ok: false, code: "internal", error: "The rebuilt environment is missing from the local registry." }
      result = await runnerDownloadZip(runner, again.envId, runnerPath, signal)
      if (!result.ok) return { ok: false, code: result.code, error: result.error }
      const env = again
      env.lastUsedAt = Date.now()
      return {
        ok: true,
        zipPath: result.value?.zipPath,
        note: `Environment was recreated; ${restored.value?.reuploaded ?? 0} files re-uploaded.`,
      }
    }
    if (!result.ok) return { ok: false, code: result.code, error: result.error }
    const env = envs.get(key)
    if (env) env.lastUsedAt = Date.now()
    return { ok: true, zipPath: result.value?.zipPath }
  })
}

/** Explicit "Reset environment" (UI) / conversation cleanup: release on the runner, then forget it locally. */
export async function releaseEnv(projectId: string, convId: string): Promise<void> {
  const key = keyOf(projectId, convId)
  const entry = envs.get(key)
  forget(key)
  if (!entry) return
  await releaseOnRunner(entry.runnerId, entry.envId)
}

/** Conversation deleted: release its environment (fire-and-forget, never blocks the delete). */
export function releaseForConversation(projectId: string, convId: string): void {
  void releaseEnv(projectId, convId)
}

/** Project deleted: drop every environment belonging to it. */
export function releaseForProject(projectId: string): void {
  const prefix = `${projectId}:`
  for (const key of [...envs.keys()]) {
    if (!key.startsWith(prefix)) continue
    const convId = key.slice(prefix.length)
    void releaseEnv(projectId, convId)
  }
}

/** Default exec timeout when the model omits one (clamped again by the client and by the runner). */
export function defaultExecTimeoutMs(): number {
  return RUNNER_LIMITS.execDefaultMs
}

/* ------------------------------------------------------------------ user exec + runner strip (rule 42) */

/** The conversation's LIVE environment right now (created by a model tool call, not yet released or replaced). */
export function liveBinding(projectId: string, convId: string): RunnerRef | null {
  const entry = envs.get(keyOf(projectId, convId))
  return entry ? { runnerId: entry.runnerId, envId: entry.envId } : null
}

/**
 * The USER's own exec (rule 42): a command the human typed on the Runner CLI page, run against the conversation's
 * ALREADY EXISTING environment. The command body never enters the model's context and its output never becomes a
 * message - it stays on that page only.
 *
 * Deliberately no app-side queue and no ensureEnv: the runner serializes exec per environment on its own (waiting
 * behind a running build is normal), and an auto-created empty workspace would run a release against nothing. An
 * environment reaped mid-use is NOT self-healed either - the replay would restore the uploaded sources but never the
 * dependencies the model installed with exec - so the honest answer is "set the environment up again".
 */
export function runUserExec(
  projectId: string,
  convId: string,
  cmd: string,
  timeoutMs: number,
  onOutput: (text: string) => void,
  signal?: AbortSignal
): Promise<RunnerExecOutcome> {
  const entry = envs.get(keyOf(projectId, convId))
  if (!entry) {
    return Promise.resolve({
      ok: false,
      code: "env_gone",
      error:
        "No runner environment exists for this conversation yet. Ask the model to set one up first (upload the " +
        "sources and install whatever the build needs), then run your command again.",
    })
  }
  const runner = kRunnerRegistry().get(entry.runnerId)
  if (!runner) {
    return Promise.resolve({
      ok: false,
      code: "runner_missing",
      error: "runner_missing: The runner this environment belongs to is no longer in the registry.",
    })
  }
  return runnerExec(runner, entry.envId, cmd, timeoutMs, onOutput, signal).then((result) => {
    if (!result.ok && result.code === "env_gone") {
      return {
        ok: false,
        code: "env_gone",
        cancelled: result.cancelled,
        error: "env_gone: The runner environment expired. Ask the model to set the environment up again, then retry.",
      }
    }
    return {
      ok: result.ok,
      error: result.error,
      code: result.code,
      cancelled: result.cancelled,
      exitCode: result.value?.exitCode,
      output: result.value?.output,
    }
  })
}

/** One (runner, environment) pair the conversation has touched - the runner strip chips and the summary list. */
export interface RunnerRefSummaryItem {
  runnerId: string
  envId: string
  /** Most recent association (message createdAt); 0 = known only from the live binding */
  lastAt: number
  /** This is the conversation's live environment right now */
  live: boolean
}

/**
 * Conversation -> involved runner environments (rule 42): scans the persisted tool parts for their display-only
 * `runnerRef` and unions the live binding, so the current environment always has a chip even when every record
 * predates the field (old conversations contribute nothing - graceful, not a hole). Keyed by (runnerId, envId),
 * newest association first, the live one pinned to the top.
 */
export function summarizeRunnerRefs(messages: ChatMessage[], live: RunnerRef | null): RunnerRefSummaryItem[] {
  const map = new Map<string, RunnerRefSummaryItem>()
  for (const msg of messages) {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    for (const part of parts) {
      if (part.type !== "tool_call") continue
      const ref = part.runnerRef
      if (!ref || typeof ref.runnerId !== "string" || typeof ref.envId !== "string" || !ref.envId) continue
      const key = `${ref.runnerId}:${ref.envId}`
      const at = typeof msg.createdAt === "number" ? msg.createdAt : 0
      const found = map.get(key)
      if (found) found.lastAt = Math.max(found.lastAt, at)
      else map.set(key, { runnerId: ref.runnerId, envId: ref.envId, lastAt: at, live: false })
    }
  }
  const out = [...map.values()]
  if (live) {
    const found = map.get(`${live.runnerId}:${live.envId}`)
    if (found) found.live = true
    else out.unshift({ runnerId: live.runnerId, envId: live.envId, lastAt: 0, live: true })
  }
  out.sort((a, b) => (a.live === b.live ? b.lastAt - a.lastAt : a.live ? -1 : 1))
  return out
}