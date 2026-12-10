/**
 * Sidebar unread aggregate (rule 18 sidebar bell): projectId -> the conversation the sidebar bell opens.
 * "Unread" = the conversation's last assistant reply is TERMINAL (done/error/stopped; a streaming tail is not
 * an unread reply yet - matching the "reply complete" notification semantics) and its id is not the read
 * marker (lastReadId, core/ui-state). Pending write confirmations / forms are NOT unread here: they already
 * carry their own notifications + Conversations badges.
 * Snapshot semantics: recomputed fire-and-forget whenever the drawer opens (Sidebar effect) - a snapshot,
 * never a resident disk watcher. Cheap: one kChatStore().list() + one loadProjectUiStates() per project
 * (list() briefs already carry the last assistant id/state, updatedAt-desc).
 */
import { proxy } from "valtio"
import { kChatStore, type ConversationBrief } from "../core/chats"
import { listProjects } from "../core/projects"
import { loadProjectUiStates, type ConversationUiState } from "../core/ui-state"

/** projectId -> the most recently updated unseen conversation id, or null when nothing is unread */
export const unreadStore = proxy<Record<string, string | null>>({})

export async function refreshUnreadTargets(): Promise<void> {
  const projects = await listProjects().catch(() => [])
  await Promise.all(
    projects.map(async (p) => {
      const [briefs, ui] = await Promise.all([
        kChatStore().list(p.id).catch((): ConversationBrief[] => []),
        loadProjectUiStates(p.id).catch((): Record<string, ConversationUiState> => ({})),
      ])
      const target = briefs.find((b) => {
        const cid = b.conversation.id
        if (!b.lastAssistantId || b.lastAssistantState === "streaming") return false
        return (ui[cid]?.lastReadId ?? null) !== b.lastAssistantId
      })
      unreadStore[p.id] = target ? target.conversation.id : null
    })
  )
}
