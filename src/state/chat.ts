/**
 * Chat session registry (valtio): supports multi-Project × multi-conversation parallel WIP (the "single active stream" is abolished).
 * - One resident SessionEntry per (projectId, convId) (messages/streaming state/draft);
 * - WIP conversations (a turn running, including waiting on card confirmation / a form) are pinned and never evicted; idle non-WIP conversations evict by LRU, capacity 10, force-flushed to disk before eviction;
 * - Bound conversation = the entry pointed to by (runtime.currentProjectId, runtime.currentConversationId);
 *   switching the binding interrupts no running turn (the orchestration layer llm/chat.ts holds the entry reference and writes its state directly).
 * - Turn runtime handles (abort/turnSeq) are stored per conversation in this module (non-proxy), used by llm/chat.ts;
 *   stop/delete/evict paths can reach them via abortTurnHandle.
 * - Persistence: llm flushUI keeps the 60ms proxy-write gate, and display updates are coalesced again in
 *   the view layer (MessageList's useSnapshotCustom, debounce 150ms / maxWait 300ms); disk writes go
 *   through schedulePersist's 800ms debounce, and persistNow stringifies a valtio derived snapshot
 *   asynchronously (yieldable-json, see core/async-json); turn wrap-up / send / background / eviction /
 *   deletion always force-flush with persistNow + flushUiState.
 */
import { proxy, snapshot } from "valtio"
import { runtime } from "./runtime"
import { cancelWriteConfirmationsFor } from "./toolflow"
import { kChatStore, lastTerminalAssistantId, type ChatMessage, type Conversation } from "../core/chats"
import { loadUiState, updateUiState, flushUiState } from "../core/ui-state"
import { cancelConversationNotification } from "./notifications"
import { releaseForConversation, releaseForProject } from "./runnerflow"

export interface SessionEntry {
  projectId: string
  convId: string
  conversation: Conversation
  messages: ChatMessage[]
  /** Input-box draft (cleared on send, debounced to a separate file) */
  draft: string
  /** Queued follow-ups (raw text, arrival order; rule 24) - mirrored to followUpStore and the UI-state file */
  followUps: string[]
  streaming: boolean
  stopped: boolean
  error: string | null
  lastErrorAt: number
  /** LRU timestamp (non-reactive use, eviction ordering only) */
  lastUsedAt: number
}

export const chatSessions = proxy<Record<string, SessionEntry>>({})

/**
 * Low-frequency draft slice (sessionKey -> text): ChatInputBar subscribes here with useSnapshot(..., {sync:true}),
 * so typing re-renders only the input bar; stream flushes never touch this proxy. entry.draft stays mirrored
 * for the registry semantics (UI-state restore / send path read it as raw data), draftStore is the render source.
 */
export const draftStore = proxy<Record<string, string>>({})

/**
 * Low-frequency follow-up queue slice (sessionKey -> string[]): FollowUpStrip (and ChatScreen's send/resume checks)
 * subscribe here, mirroring draftStore - the streaming flush path never wakes the chat shell.
 */
export const followUpStore = proxy<Record<string, string[]>>({})

/** Proxy-reference table of loaded entries (module-internal, avoids repeated unwrapping) */
const entries = new Map<string, SessionEntry>()

export function sessionKey(projectId: string, convId: string): string {
  return `${projectId}/${convId}`
}

export function getEntry(projectId: string | null, convId: string | null): SessionEntry | undefined {
  if (!projectId || !convId) return undefined
  return entries.get(sessionKey(projectId, convId))
}

export function boundKey(): string | null {
  const { currentProjectId, currentConversationId } = runtime
  if (!currentProjectId || !currentConversationId) return null
  return sessionKey(currentProjectId, currentConversationId)
}

function isBound(entry: SessionEntry): boolean {
  return sessionKey(entry.projectId, entry.convId) === boundKey()
}

function isWip(entry: SessionEntry): boolean {
  return entry.streaming || isBound(entry)
}

// ---------------------------------------------------------------------------
// Turn runtime handles (non-proxy): abort + generation number
// ---------------------------------------------------------------------------

export interface TurnHandle {
  seq: number
  abort: AbortController | null
}

const turnHandles = new Map<string, TurnHandle>()

export function turnHandle(projectId: string, convId: string): TurnHandle {
  const key = sessionKey(projectId, convId)
  let h = turnHandles.get(key)
  if (!h) {
    h = { seq: 0, abort: null }
    turnHandles.set(key, h)
  }
  return h
}

/** Abort this conversation's running turn (does not change stopped semantics; the caller decides how to mark it) */
export function abortTurnHandle(projectId: string, convId: string): void {
  const h = turnHandle(projectId, convId)
  h.seq++
  h.abort?.abort()
  h.abort = null
}

// ---------------------------------------------------------------------------
// Persistence scheduling (message files)
// ---------------------------------------------------------------------------

const PERSIST_DEBOUNCE_MS = 800
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()

export function schedulePersist(entry: SessionEntry): void {
  const key = sessionKey(entry.projectId, entry.convId)
  if (persistTimers.has(key)) return
  persistTimers.set(
    key,
    setTimeout(() => {
      persistTimers.delete(key)
      void persistNow(entry)
    }, PERSIST_DEBOUNCE_MS)
  )
}

export async function persistNow(entry: SessionEntry): Promise<void> {
  const key = sessionKey(entry.projectId, entry.convId)
  const timer = persistTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    persistTimers.delete(key)
  }
  // An evicted/released entry must never write back (prevents deleted conversations from "resurrecting" and stale copies from overwriting)
  if (entries.get(key) !== entry) return
  try {
    // Hand the async encoder a valtio derived snapshot (stable plain tree, cached - O(n) shallow at worst):
    // the raw streaming message is mutated in place between flushes, and yieldable-json forbids mutation mid-run.
    await kChatStore().saveMessages(
      entry.projectId,
      snapshot(entry.conversation) as Conversation,
      snapshot(entry.messages) as unknown as ChatMessage[]
    )
  } catch {
    // Disk-write failures are silent (same as the old persistCurrent; blob-util's serialized queue guarantees no cross-stomping)
  }
}

/** Background/eviction/full wrap-up: force-flush all resident conversations (messages + UI state) */
export async function flushAllSessions(): Promise<void> {
  for (const entry of [...entries.values()]) {
    await persistNow(entry)
    await flushUiState(entry.projectId, entry.convId)
  }
}

// ---------------------------------------------------------------------------
// LRU eviction (capacity 10, evicts only non-WIP, non-bound conversations)
// ---------------------------------------------------------------------------

const LRU_CAPACITY = 10

function touch(entry: SessionEntry): void {
  entry.lastUsedAt = Date.now()
}

function evictIfNeeded(): void {
  const candidates: SessionEntry[] = []
  for (const entry of entries.values()) {
    if (!isWip(entry)) candidates.push(entry)
  }
  if (candidates.length <= LRU_CAPACITY) return
  candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  for (const entry of candidates.slice(0, candidates.length - LRU_CAPACITY)) {
    void (async () => {
      await persistNow(entry)
      await flushUiState(entry.projectId, entry.convId)
      // The user may have re-entered/restarted this conversation during the flush: re-check before dropping to avoid killing an active conversation
      if (isWip(entry)) return
      dropEntry(entry)
    })()
  }
}

function dropEntry(entry: SessionEntry): void {
  const key = sessionKey(entry.projectId, entry.convId)
  entries.delete(key)
  turnHandles.delete(key)
  delete draftStore[key]
  delete followUpStore[key]
  const timer = persistTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    persistTimers.delete(key)
  }
  delete chatSessions[key]
}

/**
 * Release a conversation (before deletion): bump the generation number so old turns can no longer write state/persist, abort the running request,
 * cancel this conversation's pending tool approvals, and remove the entry. Deleting the disk files is the caller's kChatStore().remove job.
 */
export function releaseConversation(projectId: string, convId: string): void {
  const key = sessionKey(projectId, convId)
  const entry = entries.get(key)
  const handle = turnHandles.get(key)
  if (handle) {
    handle.seq++
    handle.abort?.abort()
    handle.abort = null
    turnHandles.delete(key)
  }
  if (entry) {
    entry.stopped = true
    cancelWriteConfirmationsFor(projectId, convId)
    cancelConversationNotification(convId)
    // The conversation's remote runner environment is destroyed with it (fire-and-forget; rule 40)
    releaseForConversation(projectId, convId)
    dropEntry(entry)
  }
}

/** Project deletion: abort all of the project's turns and release their entries (the caller then runs removeProject) */
export function dropProjectSessions(projectId: string): void {
  for (const entry of [...entries.values()]) {
    if (entry.projectId !== projectId) continue
    abortTurnHandle(entry.projectId, entry.convId)
    cancelConversationNotification(entry.convId)
    dropEntry(entry)
  }
  // Every environment of this project dies with it (fire-and-forget; rule 40)
  releaseForProject(projectId)
}

// ---------------------------------------------------------------------------
// Read receipts / drafts / metadata
// ---------------------------------------------------------------------------

/** Mark-read = the id of the last "terminal" assistant message (streaming messages can never be marked read, guarding against "peeked mid-stream, later finalization fails and the reminder is lost") */
export function touchLastRead(entry: SessionEntry): void {
  const lastId = lastTerminalAssistantId(entry.messages as ChatMessage[])
  updateUiState(entry.projectId, entry.convId, { lastReadId: lastId })
}

export function setDraft(entry: SessionEntry, text: string): void {
  entry.draft = text
  draftStore[sessionKey(entry.projectId, entry.convId)] = text
  updateUiState(entry.projectId, entry.convId, { draft: text })
}

/** Replace the follow-up queue (raw text array; always a fresh array), mirroring to followUpStore + the UI-state file */
export function setFollowUps(entry: SessionEntry, items: string[]): void {
  const next = items.slice()
  entry.followUps = next
  followUpStore[sessionKey(entry.projectId, entry.convId)] = next
  updateUiState(entry.projectId, entry.convId, { followUps: next })
}

/** Queue one follow-up (raw text, not trimmed - `/name ` keeps its U+0020 submit-marker; blank input is refused) */
export function addFollowUp(entry: SessionEntry, text: string): boolean {
  if (!text.trim()) return false
  setFollowUps(entry, [...(entry.followUps as string[]), text])
  return true
}

/** Remove one queued follow-up by index (no confirmation) */
export function removeFollowUp(entry: SessionEntry, index: number): void {
  const items = entry.followUps as string[]
  if (index < 0 || index >= items.length) return
  setFollowUps(entry, items.filter((_, i) => i !== index))
}

/** Snapshot the queue without clearing it (callers peek, build the merged message, persist history first, then take) */
export function peekFollowUps(entry: SessionEntry): string[] {
  return (entry.followUps as string[]).slice()
}

/** Take (and clear) the whole queue, or just the leading entries matching `consumed` (default: all). */
export function takeFollowUps(entry: SessionEntry, consumed?: string[]): string[] {
  const current = (entry.followUps as string[]).slice()
  if (!consumed) {
    if (current.length > 0) setFollowUps(entry, [])
    return current
  }
  // Remove exactly the leading entries the caller consumed; anything queued or deleted while the
  // history write was in flight stays in the queue.
  let n = 0
  while (n < consumed.length && n < current.length && current[n] === consumed[n]) n++
  if (n > 0) setFollowUps(entry, current.slice(n))
  return current.slice(0, n)
}

/** Whether this entry currently has queued follow-ups (raw read, never subscribes) */
export function hasFollowUps(entry: SessionEntry): boolean {
  return (entry.followUps as string[]).length > 0
}

/**
 * Duplicate a conversation from the list row menu: a resident session hands in its in-memory snapshot (latest,
 * including not-yet-flushed changes), a non-resident one reads the chat file. Busy sources are rejected by the
 * caller before this runs. Returns the new conversation; the caller then binds it with markRead (seeds lastReadId).
 */
export async function duplicateConversation(projectId: string, convId: string): Promise<Conversation> {
  const entry = getEntry(projectId, convId)
  const source = entry
    ? {
        conversation: snapshot(entry.conversation) as Conversation,
        messages: snapshot(entry.messages) as unknown as ChatMessage[],
      }
    : await kChatStore().get(projectId, convId)
  return kChatStore().duplicate(projectId, source)
}

/**
 * Single entry point for conversation-metadata changes: resident conversations mutate the object via the registry, then persist
 * (prevents a debounced persist from clobbering a rename/binding change with a stale copy); non-resident ones use storage-layer read-modify-write.
 */
export async function updateConversationMeta(
  projectId: string,
  convId: string,
  patch: Partial<Pick<Conversation, "title" | "providerId" | "model" | "summaryAt" | "agentModeId">>
): Promise<void> {
  const entry = getEntry(projectId, convId)
  if (entry) {
    Object.assign(entry.conversation, patch)
    await persistNow(entry)
    return
  }
  await kChatStore().updateMeta(projectId, convId, patch)
}

// ---------------------------------------------------------------------------
// Loading and binding
// ---------------------------------------------------------------------------

/** Fetch or load an entry (cache hit = zero IO; miss = read the chat file + the UI-state file) */
export async function ensureEntry(projectId: string, convId: string): Promise<SessionEntry> {
  const key = sessionKey(projectId, convId)
  const cached = entries.get(key)
  if (cached) {
    touch(cached)
    return cached
  }
  const [{ conversation, messages }, ui] = await Promise.all([
    kChatStore().get(projectId, convId),
    loadUiState(projectId, convId),
  ])
  const draft = ui.draft
  // Copy: the loaded UI-state object is cached in ui-state's memory map and must never share the entry's array
  const followUps = ui.followUps.slice()
  const created: SessionEntry = {
    projectId,
    convId,
    conversation,
    messages,
    draft,
    followUps,
    streaming: false,
    stopped: false,
    error: null,
    lastErrorAt: 0,
    lastUsedAt: Date.now(),
  }
  chatSessions[key] = created
  const entry = chatSessions[key]!
  entries.set(key, entry)
  draftStore[key] = draft
  followUpStore[key] = followUps.slice()
  touch(entry)
  evictIfNeeded()
  return entry
}

/**
 * Auto-landing "the project has no conversation yet" creation, single-flighted per project.
 * The landing effect re-fires on its own binding write and the delete-fallback path can race it;
 * without this gate two interleaved passes both observe an empty chat list and both create an empty
 * conversation. Concurrent callers share ONE `create()` and receive the same id (rule: a fresh
 * project always lands on exactly one empty conversation).
 */
const landingCreates = new Map<string, Promise<string>>()

export function ensureLandingConversationId(projectId: string): Promise<string> {
  const inflight = landingCreates.get(projectId)
  if (inflight) return inflight
  const run = kChatStore()
    .create(projectId)
    .then((c) => c.id)
    .finally(() => {
      if (landingCreates.get(projectId) === run) landingCreates.delete(projectId)
    })
  landingCreates.set(projectId, run)
  return run
}

/**
 * Bind a conversation: switch to (projectId, convId) and load the entry.
 * markRead=true is only for **explicit user entry** (tapping a list row / header switch / entering after create / sending);
 * automatic programmatic binding (project-switch landing, cold-start landing, post-deletion fallback) passes false — never swallow badges (prefer a false positive to a false negative).
 */
export async function bindConversation(
  projectId: string,
  convId: string,
  opts?: { markRead?: boolean }
): Promise<SessionEntry> {
  const entry = await ensureEntry(projectId, convId)
  runtime.currentProjectId = projectId
  runtime.currentConversationId = convId
  touch(entry)
  if (opts?.markRead) touchLastRead(entry)
  // The conversation is now the visible/bound one: any leftover notification for it is stale
  cancelConversationNotification(convId)
  return entry
}
