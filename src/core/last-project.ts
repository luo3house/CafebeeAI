/**
 * Last-working-project memory (app-owned session memory, NOT an export item).
 *
 * `<appRoot>/last-project.json` remembers the Project the user worked in last, so a cold start lands
 * there instead of always opening the Default project. It is deliberately kept OUT of
 * `app-settings.json` and out of every YAML transfer kind (rule 38): this is device-local UI memory
 * and must never ride an export zip or the `v1/app_settings` backup stream.
 *
 * Write policy (spec): saved automatically on every project switch with a trailing debounce of 3s
 * and a 5s max wait measured from the first pending switch - a burst of rapid switches coalesces
 * into one write, and a crash never loses more than the last few seconds of switching. A forced
 * flush runs when the app leaves the foreground (same backstop as the session flush).
 */
import { appRootPath, atomicWriteText, joinPath, readText } from "./fs"

const LAST_PROJECT_KIND = "v1/last_project"
const TRAILING_MS = 3000
const MAX_WAIT_MS = 5000

function lastProjectPath(): string {
  return joinPath(appRootPath(), "last-project.json")
}

let pendingId: string | null = null
let trailingTimer: ReturnType<typeof setTimeout> | null = null
let maxWaitTimer: ReturnType<typeof setTimeout> | null = null

/** Read the remembered project id (missing / corrupt / foreign shape = no memory) */
export async function getLastProjectId(): Promise<string | null> {
  try {
    const raw = await readText(lastProjectPath())
    const parsed = JSON.parse(raw) as { kind?: unknown; project_id?: unknown }
    if (parsed && parsed.kind === LAST_PROJECT_KIND && typeof parsed.project_id === "string" && parsed.project_id) {
      return parsed.project_id
    }
  } catch {
    // missing / corrupt = no memory; the caller falls back to the default project
  }
  return null
}

/** Record a project switch (debounced write: trailing 3s, max wait 5s from the first pending switch) */
export function scheduleSaveLastProject(projectId: string): void {
  pendingId = projectId
  if (!maxWaitTimer) {
    maxWaitTimer = setTimeout(() => {
      maxWaitTimer = null
      void flushLastProject()
    }, MAX_WAIT_MS)
  }
  if (trailingTimer) clearTimeout(trailingTimer)
  trailingTimer = setTimeout(() => {
    trailingTimer = null
    void flushLastProject()
  }, TRAILING_MS)
}

/** Write the pending value immediately (backgrounding / shutdown backstop). Best-effort: never throws. */
export async function flushLastProject(): Promise<void> {
  if (trailingTimer) {
    clearTimeout(trailingTimer)
    trailingTimer = null
  }
  if (maxWaitTimer) {
    clearTimeout(maxWaitTimer)
    maxWaitTimer = null
  }
  const id = pendingId
  if (!id) return
  pendingId = null
  try {
    await atomicWriteText(lastProjectPath(), JSON.stringify({ kind: LAST_PROJECT_KIND, project_id: id }))
  } catch {
    // losing this memory only costs one default-project landing
  }
}
