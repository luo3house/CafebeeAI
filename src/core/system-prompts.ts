/**
 * App-level single System Prompt (rule 35, single-prompt rewrite 2026-11-28): ONE global prompt shared by
 * every Project and every conversation - the multi-entry registry (picker dialog / CRUD page / per-conversation
 * `systemPromptId` binding / built-in Ask+Code rows) was removed as a clean break. `Conversation.systemPromptId`
 * is legacy and ignored; old `system-prompts.json` (the registry file) is deleted at startup.
 *
 * Storage: `<appRoot>/system-prompt.json` IS its own transfer document (same convention as app-settings.json):
 * `{ kind: "v1/system_prompt", spec: { value } }` where `value` is the raw prompt text. The editor page shows
 * that text as a YAML document (`value: string` under a `# {{var}} - description` comment block) - the comment
 * block is template decoration only and is NEVER persisted or exported.
 *
 * Variables: `{{current_time}}` (double curly braces) is substituted at WIRE-BUILD time only (llm/chat.ts) -
 * history / disk / exports keep the literal placeholder, so Regenerate picks up a fresh value. Unknown
 * placeholders pass through unchanged. New variables register in VARIABLES + VARIABLE_COMMENTS.
 *
 * Default content = the old built-in "Code" prompt text + a trailing `- Current time: {{current_time}}.` rule
 * line; when nothing is saved yet the editor opens with that default as the editable `value` content.
 */
import { parse, stringify } from "yaml"
import Config from "react-native-config"
import { APP_NAME } from "../app/app.constants"
import { joinPath, readText, ensureDir, atomicWriteText, unlink, appRootPath } from "./fs"
import { lazyInit } from "./lazy"

// ---------------------------------------------------------------------------
// Template: default prompt value + the variable comment block shown above `value:`
// ---------------------------------------------------------------------------

export const DEFAULT_PROMPT_VALUE = `You are a coding agent running inside ${Config.APP_NAME || APP_NAME}. You work in a "Project workspace": the workspace is a directory, and you can use tools to read, search, create, and edit files.
Rules:
- Inspect before changing: use list_files / search_files to locate the relevant code, then read_file the specific parts; never assume file contents.
- Follow the project's existing language, style and conventions; make the smallest change that correctly implements the request.
- Prefer edit_file (exact string replacement) over rewriting whole files. Use write_file only to create new files or when a full rewrite is truly needed.
- File writes require the user's approval unless auto-approval is enabled; this is expected behavior. A rejected write means the user declined - do not retry it.
- Only do what the user asks, and keep your answers concise.
- Current time: {{current_time}}.`

/** YAML `#` comment block above `value:` documenting every variable (format: `# {{name}} - description`). */
export const VARIABLE_COMMENTS: string[] = [
  "# {{current_time}} - Current date and time (ISO 8601 with timezone), substituted at request time.",
]

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** Current time as ISO 8601 with local timezone offset (e.g. 2026-11-28T14:33:00+08:00) */
function isoNowLocal(): string {
  const d = new Date()
  const offMin = -d.getTimezoneOffset() // minutes east of UTC
  const sign = offMin >= 0 ? "+" : "-"
  const abs = Math.abs(offMin)
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  )
}

/** Registry of template variables substituted at request time (name -> fresh value per substitution call) */
const VARIABLES: Record<string, () => string> = {
  current_time: isoNowLocal,
}

/** Substitute `{{name}}` placeholders at wire-build time; unknown placeholders pass through unchanged. */
export function substituteVars(text: string): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name: string) => VARIABLES[name]?.() ?? whole)
}

// ---------------------------------------------------------------------------
// Editor document: the YAML shown in the editor (comments + `value: <string>`)
// ---------------------------------------------------------------------------

/** Render the editor document for a prompt value: the variable comment block + a `value: <string>` mapping. */
export function renderPromptYaml(value: string): string {
  return `${VARIABLE_COMMENTS.join("\n")}\n${stringify({ value })}`
}

/**
 * Parse + validate the editor document (strict): single YAML document, exactly one top-level key `value`,
 * value a non-blank string (block scalars legal). Multi-document / extra keys / empty value are rejected
 * with an en-US single-line message (the caller shows it as a problem notice).
 */
export function parsePromptYaml(text: string): { ok: true; value: string } | { ok: false; message: string } {
  let doc: unknown
  try {
    doc = parse(text) // throws on multi-document input
  } catch (err: any) {
    return { ok: false, message: `Invalid YAML: ${String(err?.message ?? err)}` }
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, message: "The document must be a YAML mapping with a single `value` key" }
  }
  const keys = Object.keys(doc as Record<string, unknown>)
  if (keys.length !== 1 || keys[0] !== "value") {
    return { ok: false, message: "The document must contain exactly one key: `value`" }
  }
  const value = (doc as Record<string, unknown>).value
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, message: "`value` must be a non-empty string" }
  }
  return { ok: true, value }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

class SystemPromptStore {
  /** Saved prompt text, or null when nothing was saved yet (the effective value then falls back to the default) */
  private value: string | null = null

  async load(): Promise<void> {
    await ensureDir(appRootPath())
    // Legacy multi-entry registry (rule 35 pre-rewrite): deleted at startup - clean break, no migration.
    try {
      await unlink(joinPath(appRootPath(), "system-prompts.json"))
    } catch {
      // absent is the normal case
    }
    try {
      const raw = JSON.parse(await readText(this.path())) as { spec?: { value?: unknown } }
      const value = raw?.spec?.value
      this.value = typeof value === "string" && value.trim().length > 0 ? value : null
    } catch {
      this.value = null
    }
  }

  private path(): string {
    return joinPath(appRootPath(), "system-prompt.json")
  }

  /** Saved value or null (the editor uses this to decide whether to show the default template) */
  getValue(): string | null {
    return this.value
  }

  /** Value the send path uses: the saved text, else the default template. */
  effectiveValue(): string {
    return this.value ?? DEFAULT_PROMPT_VALUE
  }

  async setValue(value: string): Promise<void> {
    this.value = value
    await atomicWriteText(this.path(), JSON.stringify({ kind: "v1/system_prompt", spec: { value } }, null, 2))
  }
}

export const kSystemPromptStore = lazyInit<SystemPromptStore>(() => new SystemPromptStore())

/** Shared TextEditor validation for prompt/skill bodies: blank text stays put with an en-US notice. */
export function contentNotBlank(text: string): { ok: true; value: string } | { ok: false; message: string } {
  return text.trim().length > 0 ? { ok: true, value: text } : { ok: false, message: "The content cannot be empty" }
}
