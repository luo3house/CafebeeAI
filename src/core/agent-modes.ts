/**
 * Agent Mode registry (the "tool mode" feature): per-tool permission policies shared app-wide. A mode
 * answers one question per tool call - "run it, ask the human, or refuse it?" - and is bound per
 * conversation (`Conversation.agentModeId`, sticky like the model binding).
 *
 * Permission is a THREE-VALUE enum (breaking change, 2026-11-28):
 *   deny    = the call does NOT run; a terminal `Rejected` card appears and the model gets
 *             `This call was rejected` (deliberately indistinguishable from a human rejection).
 *             No pending item, no "Needs attention" notification - nobody is asked.
 *   ask     = pause on the approval card; the human decides (DEFAULT for unknown/missing values).
 *   approve = run immediately, no card.
 * `normalizeTools` is the ONLY normalization entry point: legacy booleans migrate losslessly
 * (`true` -> approve, `false` -> ask) so an old `tool-modes.json` keeps its modes with permissions
 * falling back to `ask`, and any unknown value reads as `ask`.
 *
 * Tool taxonomy (the only three classes; 14 tools after show_form was removed):
 *   READ   = read_file / list_files / search_files / git_diff
 *   WRITE  = write_file / edit_file / delete_file / download_file / zip_directory / run_javascript
 *   RUNNER = list_runners / runner_upload / runner_exec / runner_download
 * (list_runners is RUNNER-class on purpose: probing hosts is an outbound request, so it stays conservative.)
 *
 * Five built-in modes (read-only, never exported, stable reserved ids = all-zero uuids with an
 * incrementing tail) in fixed list order. A built-in is a FIXED POLICY with no editable map: the whole
 * allow-list is baked in, anything it does not cover is `deny` (changed 2026-11-28 - a built-in that asks the
 * human is just a slower way to say "not decided"). The ONE exception is Untrusted, which asks about every
 * single call (`ask` 14): "I do not trust this conversation, make the human approve each step" is a policy,
 * not a hole. Editing a built-in is impossible (view-only, 2026-11-29) - `View permissions` opens the editor
 * locked, and Duplicate is the path to a changeable copy.
 *   Untrusted (0001): everything ASKS                    (every call pauses on the approval card)
 *   Read      (0002): READ approve, WRITE + RUNNER deny      (the DEFAULT for new sessions)
 *   Edit      (0003): READ + WRITE approve, RUNNER deny
 *   All       (0004): everything approves
 *   Disabled  (0005): everything denies                     (a mode where no tool may run)
 * Custom modes carry a full 14-key `tools` map; a missing key (or a tool the app does not know - e.g. a tool
 * added by a later version while the mode was saved by an earlier one) reads as `ask`.
 * Deleting a bound mode falls back to Read at read time (lazy, nothing rewritten).
 *
 * Storage: `<appRoot>/tool-modes.json` (`{ modes: [{ id, name, tools }] }`, custom rows only - built-ins are
 * code). Transfer: `v1/agentmode` documents (rule 38), one per custom mode. Last-used cache: a tiny file in
 * CacheDir (`agent-mode-last.json`) remembered so NEW conversations start from the last-used mode - cache-level
 * persistence on purpose (losing it just falls back to Read).
 */
import ReactNativeBlobUtil from "react-native-blob-util"
import { joinPath, readText, ensureDir, exists, atomicWriteText, appRootPath } from "./fs"
import { lazyInit } from "./lazy"
import { uuid32 } from "./uuid"

// ---------------------------------------------------------------------------
// Tool taxonomy
// ---------------------------------------------------------------------------

export const READ_TOOLS = ["read_file", "list_files", "search_files", "git_diff"] as const
export const WRITE_TOOLS = ["write_file", "edit_file", "delete_file", "download_file", "zip_directory", "run_javascript"] as const
export const RUNNER_TOOLS = ["list_runners", "runner_upload", "runner_exec", "runner_download"] as const
/** Fixed display order for the mode editor list: READ -> WRITE -> RUNNER */
export const ALL_TOOLS: readonly string[] = [...READ_TOOLS, ...WRITE_TOOLS, ...RUNNER_TOOLS]

export type ToolClass = "read" | "write" | "runner"
export function toolClass(name: string): ToolClass | null {
  if ((READ_TOOLS as readonly string[]).includes(name)) return "read"
  if ((WRITE_TOOLS as readonly string[]).includes(name)) return "write"
  if ((RUNNER_TOOLS as readonly string[]).includes(name)) return "runner"
  return null
}

/** One-line summaries for the mode editor rows (left title = tool name, subtitle = this). en-US. */
export const TOOL_SUMMARIES: Record<string, string> = {
  read_file: "Read the text content of a file inside the Project workspace",
  list_files: "List files and subdirectories under a Project directory",
  search_files: "Search file contents in the Project workspace",
  git_diff: "Report the Project's uncommitted git changes without touching the repository",
  write_file: "Create or overwrite a text file in the Project workspace",
  edit_file: "Edit an existing file by exact string replacement",
  delete_file: "Delete a file or directory in the Project workspace",
  download_file: "Download a file from an HTTP(S) URL into the Project",
  zip_directory: "Compress a Project selection into a .zip in the Project",
  run_javascript: "Evaluate JavaScript in a sandboxed browser DOM environment",
  list_runners: "List the remote runners that are reachable right now",
  runner_upload: "Upload files from the Project into a runner workspace",
  runner_exec: "Run a shell command in a remote runner workspace",
  runner_download: "Copy files from a runner workspace back into the Project",
}

// ---------------------------------------------------------------------------
// Permission enum (deny / ask / approve)
// ---------------------------------------------------------------------------

/** Per-tool permission. Unknown or missing values read as `ask` (the conservative default). */
export type AgentModePermission = "deny" | "ask" | "approve"

/** All three permissions in display order (Deny -> Ask -> Approve). */
export const AGENT_MODE_PERMISSIONS: readonly AgentModePermission[] = ["deny", "ask", "approve"]

/**
 * Coerce ANY stored/imported value to a permission. This is the one place legacy data is accepted:
 * `true` -> approve, `false` -> ask (the old "switch ON = auto-approve" semantics), anything else -> ask.
 */
export function toPermission(value: unknown): AgentModePermission {
  if (value === "deny" || value === "ask" || value === "approve") return value
  if (value === true) return "approve"
  if (value === false) return "ask"
  return "ask"
}

/** Per-tool permission map. Missing / unknown keys read as `ask` at match time. */
export type AgentModeTools = Record<string, AgentModePermission>

/** Normalize any input map to a full 14-key map: missing/unknown = ask, unknown tool keys ignored. */
export function normalizeTools(input: Record<string, unknown> | undefined | null): AgentModeTools {
  const out: AgentModeTools = {}
  for (const name of ALL_TOOLS) out[name] = toPermission(input?.[name])
  return out
}

// ---------------------------------------------------------------------------
// Built-in modes (reserved ids = all-zero uuids with an incrementing tail)
// ---------------------------------------------------------------------------

export const BUILTIN_UNTRUSTED_ID = "00000000-0000-0000-0000-000000000001"
export const BUILTIN_READ_ID = "00000000-0000-0000-0000-000000000002"
export const BUILTIN_EDIT_ID = "00000000-0000-0000-0000-000000000003"
export const BUILTIN_ALL_ID = "00000000-0000-0000-0000-000000000004"
export const BUILTIN_DISABLED_ID = "00000000-0000-0000-0000-000000000005"

export interface AgentMode {
  id: string
  name: string
  /** Read-only for built-ins; custom rows persist a full 14-key map */
  tools: AgentModeTools
  builtin: boolean
}

/**
 * Build a full map for a built-in: listed tools `approve`, every other tool `deny`.
 * A built-in's non-listed tools are terminal `deny` (see the mode list above); only Untrusted uses
 * `askAllMap` instead of this.
 */
function toolsMap(approve: readonly string[]): AgentModeTools {
  const out: AgentModeTools = {}
  for (const name of ALL_TOOLS) out[name] = approve.includes(name) ? "approve" : "deny"
  return out
}

/**
 * Full map where EVERY tool asks (`ask` 14) - the Untrusted built-in: nothing runs unattended, nothing is
 * refused outright either, so the human decides call by call.
 */
function askAllMap(): AgentModeTools {
  const out: AgentModeTools = {}
  for (const name of ALL_TOOLS) out[name] = "ask"
  return out
}

/** Fresh objects per call - built-ins must never be mutated through the store's update paths. */
function builtinModes(): AgentMode[] {
  return [
    { id: BUILTIN_UNTRUSTED_ID, name: "Untrusted", tools: askAllMap(), builtin: true },
    { id: BUILTIN_READ_ID, name: "Read", tools: toolsMap(READ_TOOLS), builtin: true },
    { id: BUILTIN_EDIT_ID, name: "Edit", tools: toolsMap([...READ_TOOLS, ...WRITE_TOOLS]), builtin: true },
    { id: BUILTIN_ALL_ID, name: "All", tools: toolsMap(ALL_TOOLS), builtin: true },
    { id: BUILTIN_DISABLED_ID, name: "Disabled", tools: toolsMap([]), builtin: true },
  ]
}

export function isBuiltinAgentModeId(id: string | null | undefined): boolean {
  return (
    id === BUILTIN_UNTRUSTED_ID ||
    id === BUILTIN_READ_ID ||
    id === BUILTIN_EDIT_ID ||
    id === BUILTIN_ALL_ID ||
    id === BUILTIN_DISABLED_ID
  )
}

// ---------------------------------------------------------------------------
// Name validation (shared en-US copy for dialogs + notices)
// ---------------------------------------------------------------------------

export const AGENT_MODE_NAME_MAX = 24

export function validateAgentModeName(raw: string, taken: (lower: string) => boolean): string | null {
  const name = raw.trim()
  if (!name) return "Name cannot be empty"
  if (name.length > AGENT_MODE_NAME_MAX) return `Name cannot be longer than ${AGENT_MODE_NAME_MAX} characters`
  if (taken(name.toLowerCase())) return "A mode with this name already exists"
  return null
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function validRecord(value: unknown): value is { id: string; name: string; tools?: Record<string, unknown> } {
  const e = value as { id?: unknown; name?: unknown }
  return !!e && typeof e.id === "string" && typeof e.name === "string"
}

class AgentModeStore {
  /** Custom rows only; built-ins live in code */
  private modes: AgentMode[] = []

  async load(): Promise<void> {
    await ensureDir(appRootPath())
    try {
      const raw = JSON.parse(await readText(this.path())) as { modes?: unknown }
      const rows = Array.isArray(raw.modes) ? raw.modes.filter(validRecord) : []
      this.modes = rows
        .filter((r) => !isBuiltinAgentModeId(r.id))
        // Legacy boolean maps migrate here (true -> approve, false -> ask), unknown -> ask
        .map((r) => ({ id: r.id, name: r.name, tools: normalizeTools(r.tools), builtin: false }))
    } catch {
      this.modes = []
    }
  }

  private path(): string {
    return joinPath(appRootPath(), "tool-modes.json")
  }

  private async persist(): Promise<void> {
    await atomicWriteText(
      this.path(),
      JSON.stringify(
        { modes: this.modes.map((m) => ({ id: m.id, name: m.name, tools: m.tools })) },
        null,
        2
      )
    )
  }

  /** Picker / editor order: built-ins pinned first (Untrusted, Read, Edit, All, Disabled), then customs localeCompare. */
  list(): AgentMode[] {
    return [...builtinModes(), ...[...this.modes].sort((a, b) => a.name.localeCompare(b.name))]
  }

  /** Built-in or custom row; unknown id -> undefined (callers fall back to Read). */
  get(id: string | null | undefined): AgentMode | undefined {
    if (!id) return undefined
    return builtinModes().find((b) => b.id === id) ?? this.modes.find((m) => m.id === id)
  }

  /** Effective mode id: a deleted/unknown binding resolves lazily to Read (nothing is rewritten). */
  effectiveId(id: string | null | undefined): string {
    return this.get(id) ? (id as string) : BUILTIN_READ_ID
  }

  /** The gate: what may happen to `tool` under this mode? Missing/unknown tool key = ask. */
  permissionFor(id: string | null | undefined, tool: string): AgentModePermission {
    return toPermission(this.get(this.effectiveId(id))?.tools?.[tool])
  }

  nameTaken(raw: string, exceptId?: string): boolean {
    const lower = raw.trim().toLowerCase()
    return this.list().some((m) => m.id !== exceptId && m.name.toLowerCase() === lower)
  }

  async create(name: string, tools: AgentModeTools): Promise<AgentMode> {
    return this.createAt(uuid32(), name, tools)
  }

  /** Id-preserving create used by the `v1/agentmode` import. Built-in ids are reserved. */
  async createWithId(id: string, name: string, tools: AgentModeTools): Promise<AgentMode> {
    if (isBuiltinAgentModeId(id)) throw new Error(`id "${id}" is reserved by a built-in mode`)
    if (this.modes.some((m) => m.id === id)) throw new Error("a mode with this id already exists")
    return this.createAt(id, name, tools)
  }

  private async createAt(id: string, name: string, tools: AgentModeTools): Promise<AgentMode> {
    const entry: AgentMode = { id, name: name.trim(), tools: normalizeTools(tools), builtin: false }
    this.modes.push(entry)
    await this.persist()
    return entry
  }

  /** Rename a custom row (built-ins are immutable: their ids never exist in `this.modes`, so this returns). */
  async rename(id: string, name: string): Promise<void> {
    if (isBuiltinAgentModeId(id)) return
    const entry = this.modes.find((m) => m.id === id)
    if (!entry) return
    entry.name = name.trim()
    await this.persist()
  }

  /** Replace a custom row's permission map (built-ins are a fixed policy: same guard as `rename`). */
  async setTools(id: string, tools: AgentModeTools): Promise<void> {
    if (isBuiltinAgentModeId(id)) return
    const entry = this.modes.find((m) => m.id === id)
    if (!entry) return
    entry.tools = normalizeTools(tools)
    await this.persist()
  }

  async remove(id: string): Promise<void> {
    const idx = this.modes.findIndex((m) => m.id === id)
    if (idx === -1) return
    this.modes.splice(idx, 1)
    await this.persist()
  }
}

export const kAgentModeStore = lazyInit<AgentModeStore>(() => new AgentModeStore())

// ---------------------------------------------------------------------------
// Last-used cache (CacheDir, cache-level: losing it falls back to Read)
// ---------------------------------------------------------------------------

function lastUsedPath(): string {
  return joinPath(ReactNativeBlobUtil.fs.dirs.CacheDir, "agent-mode-last.json")
}

/** Last-used mode id for NEW conversations (best-effort; null = fall back to Read). Never throws. */
export async function loadLastUsedAgentModeId(): Promise<string | null> {
  try {
    if (!(await exists(lastUsedPath()))) return null
    const raw = JSON.parse(await readText(lastUsedPath())) as { id?: unknown }
    return typeof raw?.id === "string" && raw.id ? raw.id : null
  } catch {
    return null
  }
}

/** Remember the mode a conversation was switched to (best-effort; never throws). */
export async function saveLastUsedAgentModeId(id: string): Promise<void> {
  try {
    await atomicWriteText(lastUsedPath(), JSON.stringify({ id }))
  } catch {
    // cache-level: a failed write just means the next new conversation starts from Read
  }
}