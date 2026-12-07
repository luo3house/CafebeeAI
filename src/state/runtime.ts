/**
 * Runtime global state: current Project / current conversation / cached project and conversation lists.
 */
import { proxy } from "valtio"
import { subscribeKey } from "valtio/utils"
import { DEFAULT_PROJECT_ID } from "../core/uuid"
import { exists } from "../core/fs"
import { projectRoot, type ProjectMeta } from "../core/projects"
import type { Conversation } from "../core/chats"
import { getLastProjectId, scheduleSaveLastProject } from "../core/last-project"

export const runtime = proxy<{
  currentProjectId: string
  currentConversationId: string | null
  projects: ProjectMeta[]
  conversations: Conversation[]
}>({
  currentProjectId: DEFAULT_PROJECT_ID,
  currentConversationId: null,
  projects: [],
  conversations: [],
})

export function setCurrentProjectId(id: string) {
  runtime.currentProjectId = id
  runtime.currentConversationId = null
}

export function setProjects(list: ProjectMeta[]) {
  runtime.projects = list
  if (!runtime.projects.some((p) => p.id === runtime.currentProjectId)) {
    // The current project is gone → fall back to the default project
    runtime.currentProjectId = DEFAULT_PROJECT_ID
    runtime.currentConversationId = null
  }
}

export function setConversations(list: Conversation[]) {
  runtime.conversations = list
  if (runtime.currentConversationId && !list.some((c) => c.id === runtime.currentConversationId)) {
    runtime.currentConversationId = null
  }
}

let lastProjectTracking = false

/**
 * Last-working-project memory: restore the remembered project before the chat landing effect runs
 * (it awaits kApp().ready, so restoring inside bootstrap is enough), then record every switch.
 * A remembered project that no longer exists simply falls back to the default project.
 */
export async function initLastProjectMemory(): Promise<void> {
  const remembered = await getLastProjectId()
  if (remembered && (await exists(projectRoot(remembered)))) {
    runtime.currentProjectId = remembered
    runtime.currentConversationId = null
  }
  if (!lastProjectTracking) {
    lastProjectTracking = true
    // Every writer of currentProjectId (sidebar switch / bind / delete fallback / notification tap)
    // lands here - one subscription covers them all.
    subscribeKey(runtime, "currentProjectId", (id) => scheduleSaveLastProject(id))
  }
}