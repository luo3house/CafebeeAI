/**
 * runnerflow: the remote runner's conversation-scoped runtime state (rule 40).
 *
 * Scope is `(projectId, convId)` - the same boundary as `toolflow`/`formflow`, so parallel conversations never share or
 * cancel each other's environments. The MODEL never sees ids: it asks for a tag, this module resolves it, creates the
 * environment on first use, and keeps the id here.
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
 * Heartbeat: while a confirmation is pending the human may take minutes. A 60s keep-alive touches the environment so
 * the idle reaper does not destroy the thing they are about to approve. (The runner also refuses to reap an env with a
 * command in flight, but a pending CARD runs nothing.)
 */
import { proxy } from "valtio"
import { kRunnerRegistry, type RunnerRecord } from "../core/runners"
import {
  dropRunnerStaging,
  packProjectPath,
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
const heartbeats = new Map<string, ReturnType<typeof setInterval>>()
const chains = new Map<string, Promise<unknown>>()

const HEARTBEAT_MS = 60 * 1000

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

/* ------------------------------------------------------------------ tag resolution */

export interface ResolveTagResult {
  ok: boolean
  runner?: RunnerRecord
  error?: string
  code?: RunnerErrorCode
}

/**
 * Tag -> runner. App-side only (the runner never learns what a tag is), exact case-insensitive match, first entry in
 * the user's registry order wins. No match is a hard failure listing the available tags - never a silent default.
 */
export function resolveTag(tag: string): ResolveTagResult {
  const registry = kRunnerRegistry()
  if (!registry.isUsable()) {
    return {
      ok: false,
      code: "net_unreachable",
      error: "No runner is configured. Add one in Settings > Remote runner > Runner Management.",
    }
  }
  const runner = registry.resolveByTag(tag)
  if (!runner) {
    const available = registry.tagChoices()
    return {
      ok: false,
      code: "template_missing",
      error: available.length
        ? `No runner declares the tag "${tag}". Available tags: ${available.join(", ")}`
        : `No runner declares the tag "${tag}", and no runner has any tags configured.`,
    }
  }
  return { ok: true, runner }
}

/* ------------------------------------------------------------------ env lifecycle */

/** Stop the keep-alive (called when the pending state settles, either way). */
export function stopHeartbeat(projectId: string, convId: string): void {
  const key = keyOf(projectId, convId)
  const timer = heartbeats.get(key)
  if (timer) clearInterval(timer)
  heartbeats.delete(key)
}

/**
 * Keep an environment alive while a human decides. Idempotent: one timer per conversation. The touch itself is a
 * no-op request on the runner (a health call) - the runner counts any authenticated request as activity.
 */
export function startHeartbeat(projectId: string, convId: string): void {
  const key = keyOf(projectId, convId)
  if (heartbeats.has(key)) return
  if (!envs.has(key)) return
  const timer = setInterval(() => {
    const entry = envs.get(key)
    if (!entry) {
      stopHeartbeat(projectId, convId)
      return
    }
    entry.lastUsedAt = Date.now()
  }, HEARTBEAT_MS)
  heartbeats.set(key, timer)
}

/** Drop the local record without calling the runner (used when the env is already known gone). */
function forget(key: string): void {
  envs.delete(key)
  publish(key)
  const timer = heartbeats.get(key)
  if (timer) clearInterval(timer)
  heartbeats.delete(key)
}

/**
 * Ensure an environment exists, creating it from the runner's template for that tag.
 * The template comes from the REGISTRY entry (app-side), because the runner only understands template names.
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
  // A different runner was bound (the user edited the registry) - the old env is unreachable, forget it locally.
  if (existing) forget(key)

  const created = await runnerCreateEnv(runner, runner.template, signal)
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

/** Fetch a runner path as a zip into cache staging; `extractIntoProject` commits it after approval. */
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
  const runner = kRunnerRegistry().get(entry.runnerId)
  if (!runner) return
  await runnerRelease(runner, entry.envId).catch(() => undefined)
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