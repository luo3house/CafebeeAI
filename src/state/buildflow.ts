/**
 * buildflow: the `build_project` execution bridge (rule 40). Owns the ONE sandbox container allowed
 * process-wide, the FIFO wait in front of it, and the chunked transfer in both directions.
 *
 * Shape difference from evalflow (deliberate): evaluation WebViews are one-shot and torn down on settle; a build
 * container is EXPENSIVE (it holds an installed node_modules), so it outlives the build that created it. It
 * follows the last project that used it, survives project switches, and is reclaimed by an idle timer - that is
 * how "one container process-wide" and "the container stays warm" coexist.
 *
 * Two identities, deliberately separate (a shared one deadlocks the pump):
 * - `session` = the mounted WebView (stable while the container is warm);
 * - the JOB currently borrowing it (at most one). A settled job leaves the session mounted for the next one.
 *
 * Stop/preempt does the opposite of settle: it tears the WebView down, which is the only way to interrupt JS
 * inside it, and the installation is lost (the tool description says so).
 *
 * Every byte crosses the WebView bridge as base64 in chunk-sized slices; one envelope serves the mount
 * (Project -> container) and the artifacts (container -> Project), which stage in a cache directory until the
 * human approves the write.
 */
import { proxy } from "valtio"
import { BUILD_LIMITS } from "../core/build-limits"
import { BUILD_BOOT_ERROR, buildSandboxDoc } from "../llm/sandbox-doc"
import { startSandboxServer, stopSandboxServer } from "react-native-sandbox-srv"
import { appendBytes, statOf, unlink } from "../core/fs"
import { base64ToBytes } from "../core/base64"
import { createBuildStaging, planMount, planMountAt, stagingPath, dropStaging } from "../core/build-sandbox"
import { setDownloadProgress, clearDownloadProgress } from "./toolflow"

export const BUILD_CANCELLED_ERROR = "user_cancelled: The user has interrupted this operation."
export const BUILD_STALL_ERROR = `The build stopped responding (no output for ${Math.round(BUILD_LIMITS.stallTimeoutMs / 1000)} seconds)`

export type BuildStage = "boot" | "mount" | "install" | "build" | "upload"

export interface BuildResultFile {
  /** Path inside the container, as produced by the build */
  sandboxPath: string
  /** Absolute path of the staged artifact in the cache */
  staged: string
  bytes: number
}

export interface BuildOutcome {
  ok: boolean
  stage?: BuildStage
  error?: string
  exitCode?: number
  logs?: string
  files?: BuildResultFile[]
  /** Staging directory holding the artifacts (the caller disposes of it after writing or rejecting) */
  stagingDir?: string
}

interface BuildJob {
  id: string
  projectId: string
  script: string
  reinstall: boolean
  uploads: string[]
  /** Absolute directory mounted instead of the project root (Debug harness fixture only) */
  sourceDir?: string
  /** Project-relative subdirectory to mount (empty = whole project) */
  mount: string
  stagingDir: string
  settled: boolean
  resolve: (outcome: BuildOutcome) => void
  cleanup: () => void
  /** Bytes appended so far per sandbox path */
  received: Map<string, number>
  /** Staged files already opened, so a repeated seq 0 cannot double-append */
  opened: Set<string>
  stallTimer: ReturnType<typeof setTimeout> | null
  /** The phase the page last reported (install / build / upload); mount is ours */
  pageStage: BuildStage | null
}

const jobs = new Map<string, BuildJob>()
const waiting: string[] = []
const senders = new Map<string, (msg: Record<string, unknown>) => void>()

/** Reactive surface for the host and the tool card. `sessionId` non-null = a mounted container. */
export const buildflow = proxy<{
  sessionId: string | null
  /** Project the live container was last mounted with (informational; the container is not destroyed on switch) */
  containerProjectId: string | null
  origin: string
  phase: "off" | "booting" | "mounting" | "installing" | "building" | "uploading"
}>({ sessionId: null, containerProjectId: null, origin: "", phase: "off" })

let sessionSeq = 0
let idleTimer: ReturnType<typeof setTimeout> | null = null

/** The job currently using the live container (undefined when the container is warm but idle). */
function currentJob(): BuildJob | undefined {
  const id = activeJobId
  if (!id) return undefined
  const job = jobs.get(id)
  return job && !job.settled ? job : undefined
}

let activeJobId: string | null = null

export function getBuildJob(id: string): BuildJob | undefined {
  return jobs.get(id)
}

function armIdle(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (jobs.size > 0 || activeJobId) return
    void destroyContainer()
  }, BUILD_LIMITS.idleRecycleMs)
}

function armStall(job: BuildJob): void {
  if (job.stallTimer) clearTimeout(job.stallTimer)
  job.stallTimer = setTimeout(() => {
    settle(job, { ok: false, stage: stageOf(job), error: BUILD_STALL_ERROR })
  }, BUILD_LIMITS.stallTimeoutMs)
}

/** Which phase the given job is in (install/build are page-reported; mount is ours). */
function stageOf(job: BuildJob): BuildStage {
  if (job.pageStage) return job.pageStage
  return job.mount ? "mount" : "boot"
}

/** Tear the container down: unmounting the WebView is the only way to stop JS already running inside it. */
let destroying = false
export async function destroyContainer(): Promise<void> {
  if (destroying) return
  destroying = true
  try {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
    for (const job of [...jobs.values()]) settle(job, { ok: false, stage: stageOf(job), error: BUILD_CANCELLED_ERROR })
    activeJobId = null
    buildflow.sessionId = null
    buildflow.containerProjectId = null
    buildflow.origin = ""
    buildflow.phase = "off"
    senders.clear()
    await stopSandboxServer()
  } finally {
    destroying = false
  }
}

function pump(): void {
  if (activeJobId) return
  while (waiting.length > 0) {
    const id = waiting.shift()!
    const job = jobs.get(id)
    if (!job || job.settled) continue
    void launch(job)
    return
  }
}

async function launch(job: BuildJob): Promise<void> {
  // A job in flight must never race the idle reclaimer: clearing it here is what keeps a warm container alive
  // while it is actually working.
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  activeJobId = job.id
  buildflow.containerProjectId = job.projectId
  buildflow.phase = "booting"
  if (buildflow.sessionId && buildflow.origin) {
    // A warm container is reused as-is: its page script never re-posts "ready", so the mount starts from here.
    const sessionId = buildflow.sessionId
    for (let attempt = 0; attempt < 40; attempt++) {
      if (job.settled) return
      if (senders.has(sessionId)) break
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50)
      })
    }
    void beginJob(sessionId)
    return
  }
  const origin = await startSandboxServer(buildSandboxDoc())
  if (!origin) {
    settle(job, { ok: false, stage: "boot", error: `${BUILD_BOOT_ERROR}: the sandbox origin could not be served` })
    return
  }
  buildflow.origin = origin
  buildflow.sessionId = `sandbox_${Date.now()}_${sessionSeq++}`
  // Wait for the page's own "ready" message (which also reports cross-origin isolation).
}

function settle(job: BuildJob, outcome: BuildOutcome): void {
  if (job.settled) return
  job.settled = true
  if (job.stallTimer) clearTimeout(job.stallTimer)
  job.cleanup()
  const waitIdx = waiting.indexOf(job.id)
  if (waitIdx >= 0) waiting.splice(waitIdx, 1)
  jobs.delete(job.id)
  clearDownloadProgress(job.id)
  if (activeJobId === job.id) activeJobId = null
  buildflow.phase = "off"
  if (!outcome.ok && (outcome.stage === "boot" || outcome.stage === "mount")) {
    // A container that could not boot / mount is untrustworthy: drop it so the next attempt starts clean.
    void destroyContainer()
  } else {
    armIdle()
  }
  job.resolve({ ...outcome, stagingDir: job.stagingDir })
  pump()
}

/**
 * Run one build. The promise never rejects: the outcome is always an envelope. Aborting (stop/preempt) tears the
 * container down with the user_cancelled error, exactly like stopping an evaluation.
 */
export function requestBuild(
  id: string,
  req: { projectId: string; script: string; reinstall: boolean; uploads: string[]; mount?: string; sourceDir?: string },
  signal?: AbortSignal
): Promise<BuildOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, stage: "boot", error: BUILD_CANCELLED_ERROR })
      return
    }
    const existing = jobs.get(id)
    if (existing) settle(existing, { ok: false, stage: stageOf(existing), error: BUILD_CANCELLED_ERROR })
    const onAbort = () => {
      if (!jobs.has(id)) return
      void destroyContainer()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    const job: BuildJob = {
      id,
      projectId: req.projectId,
      script: req.script,
      reinstall: req.reinstall,
      uploads: req.uploads,
      sourceDir: req.sourceDir,
      mount: req.mount ?? "",
      stagingDir: "",
      settled: false,
      resolve,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
      received: new Map(),
      opened: new Set(),
      stallTimer: null,
      pageStage: null,
    }
    jobs.set(id, job)
    void (async () => {
      job.stagingDir = await createBuildStaging()
      if (job.settled) {
        await dropStaging(job.stagingDir)
        return
      }
      waiting.push(id)
      pump()
    })()
  })
}

/** Host -> flow: the page reported readiness (fresh boot only; a warm session goes through beginJob directly). */
export async function onPageReady(sessionId: string): Promise<void> {
  if (buildflow.sessionId !== sessionId) return
  await beginJob(sessionId)
}

/** Mount the project and start the command on the given live session. */
async function beginJob(sessionId: string): Promise<void> {
  const job = currentJob()
  if (!job) {
    // Warm container with nothing to do: stay mounted, wait for the next job.
    buildflow.phase = "off"
    return
  }
  buildflow.phase = "mounting"
  job.pageStage = "mount"
  armStall(job)
  const plan = job.sourceDir ? await planMountAt(job.sourceDir) : await planMount(job.projectId, job.mount)
  if (job.settled) return
  if (!plan.ok) {
    settle(job, { ok: false, stage: "mount", error: plan.error })
    return
  }
  const sender = senders.get(sessionId)
  if (!sender) {
    settle(job, { ok: false, stage: "boot", error: BUILD_BOOT_ERROR })
    return
  }
  for (const entry of plan.entries) {
    for (let seq = 0; seq < entry.chunks.length; seq++) {
      sender({ t: "mount", path: entry.path, seq, total: entry.chunks.length, b64: entry.chunks[seq] })
      if (job.settled) return
      armStall(job)
    }
  }
  sender({ t: "mountEnd", files: plan.entries.map((e) => e.path) })
  sender({ t: "run", script: job.script, reinstall: job.reinstall, uploads: job.uploads })
}

/** Host -> flow: page stage transitions (install / build / upload). */
export function onPageStage(sessionId: string, stage: string): void {
  if (buildflow.sessionId !== sessionId) return
  const job = currentJob()
  if (!job) return
  if (stage === "install" || stage === "build" || stage === "upload") job.pageStage = stage
  if (stage === "install") buildflow.phase = "installing"
  else if (stage === "build") buildflow.phase = "building"
  else if (stage === "upload") buildflow.phase = "uploading"
  else if (stage === "mount") buildflow.phase = "mounting"
  armStall(job)
}

/** Host -> flow: page heartbeat re-arms the stall watchdog (a quiet npm install still emits progress). */
export function onPageHeartbeat(sessionId: string): void {
  if (buildflow.sessionId !== sessionId) return
  const job = currentJob()
  if (job) armStall(job)
}

/** Host -> flow: one artifact chunk, appended straight to its staged file (never buffered in JS). */
export async function onPageFileChunk(sessionId: string, sandboxPath: string, seq: number, b64: string): Promise<void> {
  if (buildflow.sessionId !== sessionId) return
  const job = currentJob()
  if (!job || job.settled) return
  armStall(job)
  const target = stagingPath(job.stagingDir, sandboxPath)
  const bytes = base64ToBytes(b64)
  if (bytes.length === 0) return
  if (seq === 0) {
    if (job.opened.has(sandboxPath)) return
    job.opened.add(sandboxPath)
    job.received.set(sandboxPath, 0)
  }
  const total = (job.received.get(sandboxPath) ?? 0) + bytes.length
  if (total > BUILD_LIMITS.uploadTotalBytes) {
    settle(job, {
      ok: false,
      stage: "upload",
      error: `The artifacts exceed the ${Math.round(BUILD_LIMITS.uploadTotalBytes / (1024 * 1024))} MB transfer limit`,
    })
    return
  }
  job.received.set(sandboxPath, total)
  setDownloadProgress(job.id, total, 0)
  try {
    await appendBytes(target, bytes)
  } catch (err: any) {
    settle(job, { ok: false, stage: "upload", error: `Could not stage the artifact: ${err?.message ?? String(err)}` })
  }
}

/** Host -> flow: the page finished (success, or a staged failure with the stage it died in). */
export async function onPageDone(
  sessionId: string,
  msg: { ok?: boolean; stage?: string; error?: string; exitCode?: number; logs?: string; files?: { path: string; bytes: number }[] }
): Promise<void> {
  if (buildflow.sessionId !== sessionId) return
  const job = currentJob()
  if (!job || job.settled) return
  if (msg.ok !== true) {
    const stage = (msg.stage as BuildStage | undefined) ?? stageOf(job)
    settle(job, {
      ok: false,
      stage,
      error: msg.error ? String(msg.error) : "The build failed",
      exitCode: msg.exitCode,
      logs: trimLogs(msg.logs),
    })
    return
  }
  const declared = Array.isArray(msg.files) ? msg.files : []
  if (declared.length > BUILD_LIMITS.uploadMaxFiles) {
    settle(job, {
      ok: false,
      stage: "upload",
      error: `Too many artifacts (${declared.length}, limit ${BUILD_LIMITS.uploadMaxFiles}): upload fewer files`,
      logs: trimLogs(msg.logs),
    })
    return
  }
  const files: BuildResultFile[] = []
  for (const entry of declared) {
    const staged = stagingPath(job.stagingDir, entry.path)
    const st = await statOf(staged)
    const bytes = Number(st?.size ?? 0)
    if (!Number.isFinite(bytes) || bytes <= 0) {
      await unlink(staged).catch(() => {})
      continue
    }
    files.push({ sandboxPath: entry.path, staged, bytes })
  }
  settle(job, { ok: true, exitCode: msg.exitCode ?? 0, logs: trimLogs(msg.logs), files })
}

/** Log tail cap: the model reads the END of a build log (that is where the failure is); the head is marked, never dropped silently. */
function trimLogs(logs: string | undefined): string {
  const text = typeof logs === "string" ? logs : ""
  if (text.length <= BUILD_LIMITS.logTailBytes) return text
  const cut = text.slice(text.length - BUILD_LIMITS.logTailBytes)
  return `[... output truncated: showing the last ${Math.round(BUILD_LIMITS.logTailBytes / 1024)} KB]\n${cut}`
}

export function registerSender(sessionId: string, send: (msg: Record<string, unknown>) => void): void {
  senders.set(sessionId, send)
}

export function unregisterSender(sessionId: string): void {
  senders.delete(sessionId)
}

/** Host -> flow: the WebView never loaded the loopback page at all. */
export function onPageLoadFailed(sessionId: string): void {
  if (buildflow.sessionId !== sessionId) return
  const job = currentJob()
  if (!job) return
  settle(job, { ok: false, stage: "boot", error: `${BUILD_BOOT_ERROR}: the page did not load` })
}