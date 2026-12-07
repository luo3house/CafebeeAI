/**
 * Remote runner registry (rule 40): app-level configuration for the remote-runner feature.
 *
 * Non-secret metadata lives in `<appRoot>/runners.json` (`{ kind: "v1/runners", items }`, atomic writes); the bearer
 * token lives in EncryptedStorage under `v1_runner_{id}_secret` - the same rule 29 contract as provider keys and git
 * credentials, i.e. never in the sandbox file system and never in an export unless the transfer kind opts in.
 *
 * **The model addresses a runner by its registry id, not by a tag.** Tags are descriptive metadata the model reads
 * (through `list_runners`) and reasons about itself; nothing in this app routes on them. That is why `items` order
 * has no functional meaning any more - it is display order, and there is no move up/down.
 *
 * Transport: both `http://` and `https://` are accepted. HTTPS is the intended path (the app pins its own CA); HTTP
 * trades transport security away and the form says so, because the token and every uploaded byte travel in the clear.
 *
 * Everything is en-US (rule 14); the module holds no UI.
 */
import EncryptedStorage from "react-native-encrypted-storage"
import { appRootPath, atomicWriteText, exists, joinPath, readText } from "./fs"
import { lazyInit } from "./lazy"
import { uuid32 } from "./uuid"

export interface RunnerRecord {
  id: string
  name: string
  /** Base URL including the scheme, e.g. `https://10.0.0.5:8787` or `http://10.0.0.5:8787` (no trailing slash) */
  baseUrl: string
  /** Descriptive capability tags; the runner never sees them and the app never routes on them */
  tags: string[]
  createdAt: number
}

export const RUNNER_NAME_MAX = 48
export const RUNNER_TAG_MAX = 24
export const RUNNER_TAGS_MAX = 12

function storePath(): string {
  return joinPath(appRootPath(), "runners.json")
}

function secretKey(id: string): string {
  return `v1_runner_${id}_secret`
}

/**
 * Tolerance rule: missing fields are fine, unknown fields are ignored. A record written by an older version still
 * carried `template`; requiring it here (or rejecting the record for having it) would silently empty the user's list.
 */
function validRecord(value: unknown): value is RunnerRecord {
  const r = value as RunnerRecord
  return (
    !!r &&
    typeof r.id === "string" &&
    typeof r.name === "string" &&
    typeof r.baseUrl === "string" &&
    Array.isArray(r.tags) &&
    r.tags.every((t) => typeof t === "string")
  )
}

/** Trim + drop empties + dedupe case-insensitively, preserving the typed order. */
export function normalizeTags(tags: string[]): string[] {
  const out: string[] = []
  for (const raw of tags) {
    const t = raw.trim()
    if (!t) continue
    if (out.some((x) => x.toLowerCase() === t.toLowerCase())) continue
    out.push(t)
  }
  return out
}

/** Comma / space separated tag text -> list (the form's single-line input) */
export function parseTags(text: string): string[] {
  return normalizeTags(text.split(/[,、\s]+/))
}

export function tagsToText(tags: string[]): string {
  return tags.join(", ")
}

/** True when the URL is https (the only scheme that gets CA pinning). */
export function isSecureUrl(baseUrl: string): boolean {
  return /^https:\/\//i.test(baseUrl.trim())
}

export interface RunnerInput {
  name: string
  baseUrl: string
  tags: string[]
}

export type RunnerValidation = { ok: true; value: RunnerInput } | { ok: false; message: string }

/**
 * Field validation shared by the form and the YAML import. Both schemes are accepted now; `https://` is what the
 * form recommends (and the only one that gets a pinned CA), while `http://` is a deliberate downgrade the user is
 * warned about rather than blocked from.
 */
export function validateRunnerInput(raw: { name?: string; baseUrl?: string; tags?: string[] | string }): RunnerValidation {
  const name = (raw.name ?? "").trim()
  const baseUrl = (raw.baseUrl ?? "").trim().replace(/\/+$/, "")
  const tags = normalizeTags(Array.isArray(raw.tags) ? raw.tags : parseTags(raw.tags ?? ""))

  if (!name) return { ok: false, message: "Name cannot be empty." }
  if (name.length > RUNNER_NAME_MAX) return { ok: false, message: `Name is too long (max ${RUNNER_NAME_MAX} characters).` }
  if (!baseUrl) return { ok: false, message: "Base URL cannot be empty." }
  if (!/^https?:\/\/[^\s/]+/i.test(baseUrl)) {
    return { ok: false, message: "Base URL must start with http:// or https://." }
  }
  if (/\s/.test(baseUrl)) return { ok: false, message: "Base URL cannot contain spaces." }
  if (tags.length > RUNNER_TAGS_MAX) return { ok: false, message: `Too many tags (max ${RUNNER_TAGS_MAX}).` }
  for (const tag of tags) {
    if (tag.length > RUNNER_TAG_MAX) {
      return { ok: false, message: `Tag "${tag}" is too long (max ${RUNNER_TAG_MAX} characters).` }
    }
    if (!/^[A-Za-z0-9._-]+$/.test(tag)) {
      return { ok: false, message: `Tag "${tag}" may only contain letters, digits, dot, dash and underscore.` }
    }
  }
  return { ok: true, value: { name, baseUrl, tags } }
}

export type RunnerLookup =
  | { ok: true; runner: RunnerRecord }
  | {
      ok: false
      /** Why the lookup failed; the caller turns this into model-facing copy AFTER probing liveness. */
      reason: "none_configured" | "missing_id" | "unknown_id" | "ambiguous"
      /** The id the model passed (trimmed; empty for `missing_id`) */
      needle: string
      /**
       * Health-blind candidate set for the failure message: every configured record (`unknown_id`/`missing_id`), or
       * the prefix matches (`ambiguous`). Never a name string - the caller filters these to reachable ones so a dead
       * machine never appears as a candidate.
       */
      candidates: RunnerRecord[]
    }

class RunnerRegistry {
  private items: RunnerRecord[] = []
  private loaded = false

  async load(): Promise<void> {
    this.items = []
    this.loaded = true
    try {
      if (!(await exists(storePath()))) return
      const doc = JSON.parse(await readText(storePath())) as { items?: unknown }
      const list = Array.isArray(doc?.items) ? doc.items : []
      this.items = list.filter(validRecord).map(({ id, name, baseUrl, tags, createdAt }) => ({
        id,
        name,
        baseUrl,
        tags: [...tags],
        createdAt: typeof createdAt === "number" ? createdAt : 0,
      }))
    } catch {
      this.items = []
    }
  }

  isLoaded(): boolean {
    return this.loaded
  }

  private async persist(): Promise<void> {
    await atomicWriteText(storePath(), JSON.stringify({ kind: "v1/runners", items: this.items }, null, 2))
  }

  /** Display order (insertion order). Nothing routes on it. */
  list(): RunnerRecord[] {
    return this.items
  }

  get(id: string): RunnerRecord | undefined {
    return this.items.find((r) => r.id === id)
  }

  async create(input: RunnerInput, token: string): Promise<RunnerRecord> {
    const record: RunnerRecord = {
      id: uuid32(),
      name: input.name,
      baseUrl: input.baseUrl,
      tags: input.tags,
      createdAt: Date.now(),
    }
    this.items = [...this.items, record]
    await this.persist()
    if (token.trim()) await EncryptedStorage.setItem(secretKey(record.id), token.trim())
    return record
  }

  /** Import path: keeps the given id so a `runner_id` written down elsewhere survives a round-trip. */
  async createWithId(id: string, input: RunnerInput): Promise<RunnerRecord> {
    const record: RunnerRecord = {
      id,
      name: input.name,
      baseUrl: input.baseUrl,
      tags: input.tags,
      createdAt: Date.now(),
    }
    this.items = [...this.items, record]
    await this.persist()
    return record
  }

  /**
   * `token === null` explicitly clears the stored token (the "no token" case); `undefined` leaves it untouched (the
   * form shows a masked placeholder, so an untouched field must not wipe the secret).
   */
  async update(id: string, input: RunnerInput, token?: string | null): Promise<void> {
    const idx = this.items.findIndex((r) => r.id === id)
    if (idx < 0) return
    const next: RunnerRecord = { ...this.items[idx], ...input }
    const items = [...this.items]
    items[idx] = next
    this.items = items
    await this.persist()
    if (token === null) await this.removeToken(id)
    else if (token !== undefined && token.trim()) await EncryptedStorage.setItem(secretKey(id), token.trim())
  }

  async remove(id: string): Promise<void> {
    this.items = this.items.filter((r) => r.id !== id)
    await this.persist()
    await this.removeToken(id)
  }

  private async removeToken(id: string): Promise<void> {
    try {
      await EncryptedStorage.removeItem(secretKey(id))
    } catch {
      // key may not exist
    }
  }

  async tokenOf(id: string): Promise<string | null> {
    try {
      return await EncryptedStorage.getItem(secretKey(id))
    } catch {
      return null
    }
  }

  /** Write just the secret half (the import path, which creates/updates metadata separately). */
  async setToken(id: string, token: string): Promise<void> {
    const value = token.trim()
    if (!value) return
    try {
      await EncryptedStorage.setItem(secretKey(id), value)
    } catch {
      // Best effort: a failed secret write leaves the entry without a token, which the user can fix in the form.
    }
  }

  /** True when the feature can offer its tools: at least one endpoint is configured (rule 40). */
  isUsable(): boolean {
    return this.items.length > 0
  }

  /**
   * Resolve the model-supplied id (tool argument). Exact match first; when that misses, a UNIQUE PREFIX of at least
   * 4 characters is accepted, because a model copying a 32-character id occasionally truncates it and a hard failure
   * there would cost the whole turn. Ambiguity is never resolved silently - it reports the candidates instead.
   *
   * `runner_id` is REQUIRED on every runner_* tool: a missing/empty id is a hard failure (rule 40), never "the only
   * one". Matching stays health-blind and synchronous; liveness probing happens only in the failure-message layer.
   */
  resolve(id: string): RunnerLookup {
    const items = this.items
    const needle = id.trim()
    if (items.length === 0) {
      return { ok: false, reason: "none_configured", needle, candidates: [] }
    }
    if (!needle) {
      return { ok: false, reason: "missing_id", needle, candidates: items }
    }

    const exact = items.find((r) => r.id === needle)
    if (exact) return { ok: true, runner: exact }

    const lower = needle.toLowerCase()
    if (lower.length >= 4) {
      const prefixed = items.filter((r) => r.id.toLowerCase().startsWith(lower))
      if (prefixed.length === 1) return { ok: true, runner: prefixed[0] }
      if (prefixed.length > 1) {
        return { ok: false, reason: "ambiguous", needle, candidates: prefixed }
      }
    }
    return { ok: false, reason: "unknown_id", needle, candidates: items }
  }

  /** Every declared tag, deduped and sorted - display/import convenience only, nothing routes on it. */
  tagChoices(): string[] {
    const seen = new Map<string, string>()
    for (const record of this.items) {
      for (const tag of record.tags) {
        const key = tag.toLowerCase()
        if (!seen.has(key)) seen.set(key, tag)
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b))
  }
}

export const kRunnerRegistry = lazyInit<RunnerRegistry>(() => new RunnerRegistry())