/**
 * Remote runner registry (rule 40): app-level configuration for the remote-runner feature.
 *
 * Non-secret metadata lives in `<appRoot>/runners.json` (`{ kind: "v1/runners", items }`, atomic writes);
 * the bearer token lives in EncryptedStorage under `v1_runner_{id}_secret` - the same rule 29 contract as
 * provider keys and git credentials, i.e. never in the sandbox file system and never in an export unless the
 * transfer kind opts in.
 *
 * Tags are an APP-SIDE concept (deliberate): the model asks for a tag, this registry matches it (case-insensitive
 * exact match, the FIRST entry in the user's own order wins) and only `{ template }` is ever sent to the runner -
 * the runner does not understand tags at all. `items` order is therefore user-significant: nothing here sorts
 * the list (no localeCompare), unlike the provider/model lists.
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
  /** Base URL including the scheme, e.g. `https://10.0.0.5:8787` (no trailing slash is stored) */
  baseUrl: string
  /** App-side capability tags; the runner never sees them */
  tags: string[]
  /** Environment template name handed to the runner on start (the runner owns what it means) */
  template: string
  createdAt: number
}

export const RUNNER_NAME_MAX = 48
export const RUNNER_TEMPLATE_MAX = 48
export const RUNNER_TAG_MAX = 24
export const RUNNER_TAGS_MAX = 12

function storePath(): string {
  return joinPath(appRootPath(), "runners.json")
}

function secretKey(id: string): string {
  return `v1_runner_${id}_secret`
}

function validRecord(value: unknown): value is RunnerRecord {
  const r = value as RunnerRecord
  return (
    !!r &&
    typeof r.id === "string" &&
    typeof r.name === "string" &&
    typeof r.baseUrl === "string" &&
    typeof r.template === "string" &&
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

export interface RunnerInput {
  name: string
  baseUrl: string
  tags: string[]
  template: string
}

export type RunnerValidation = { ok: true; value: RunnerInput } | { ok: false; message: string }

/**
 * Field validation shared by the form and (later) the YAML import. `https://` is required on purpose: the only
 * trust path for runner traffic is the pinned-CA client, so a plain-http endpoint would silently drop transport
 * security (rule 40).
 */
export function validateRunnerInput(raw: {
  name?: string
  baseUrl?: string
  tags?: string[] | string
  template?: string
}): RunnerValidation {
  const name = (raw.name ?? "").trim()
  const baseUrl = (raw.baseUrl ?? "").trim().replace(/\/+$/, "")
  const template = (raw.template ?? "").trim()
  const tags = normalizeTags(Array.isArray(raw.tags) ? raw.tags : parseTags(raw.tags ?? ""))

  if (!name) return { ok: false, message: "Name cannot be empty." }
  if (name.length > RUNNER_NAME_MAX) return { ok: false, message: `Name is too long (max ${RUNNER_NAME_MAX} characters).` }
  if (!baseUrl) return { ok: false, message: "Base URL cannot be empty." }
  if (!/^https:\/\/[^\s/]+/i.test(baseUrl)) {
    return { ok: false, message: "Base URL must start with https:// (the runner is reached over TLS only)." }
  }
  if (/\s/.test(baseUrl)) return { ok: false, message: "Base URL cannot contain spaces." }
  if (!template) return { ok: false, message: "Template cannot be empty." }
  if (template.length > RUNNER_TEMPLATE_MAX) {
    return { ok: false, message: `Template is too long (max ${RUNNER_TEMPLATE_MAX} characters).` }
  }
  if (tags.length > RUNNER_TAGS_MAX) return { ok: false, message: `Too many tags (max ${RUNNER_TAGS_MAX}).` }
  for (const tag of tags) {
    if (tag.length > RUNNER_TAG_MAX) {
      return { ok: false, message: `Tag "${tag}" is too long (max ${RUNNER_TAG_MAX} characters).` }
    }
    if (!/^[A-Za-z0-9._-]+$/.test(tag)) {
      return { ok: false, message: `Tag "${tag}" may only contain letters, digits, dot, dash and underscore.` }
    }
  }
  return { ok: true, value: { name, baseUrl, tags, template } }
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
      this.items = list.filter(validRecord)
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

  /** Registry order is user order (tag matching depends on it). */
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
      template: input.template,
      createdAt: Date.now(),
    }
    this.items = [...this.items, record]
    await this.persist()
    if (token.trim()) await EncryptedStorage.setItem(secretKey(record.id), token.trim())
    return record
  }

  /**
   * `token === null` explicitly clears the stored token (the "no token" case); `undefined` leaves it untouched
   * (the form shows a masked placeholder, so an untouched field must not wipe the secret).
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

  /** Moving an entry in the registry changes which one wins a tag match. */
  async move(id: string, direction: -1 | 1): Promise<void> {
    const idx = this.items.findIndex((r) => r.id === id)
    const target = idx + direction
    if (idx < 0 || target < 0 || target >= this.items.length) return
    const items = [...this.items]
    const [record] = items.splice(idx, 1)
    items.splice(target, 0, record)
    this.items = items
    await this.persist()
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

  /**
   * Tag -> record, app-side only. Case-insensitive exact match; the first entry in registry order wins.
   * Returns null when nothing matches (the caller turns that into a hard failure listing `tagChoices()`).
   */
  resolveByTag(tag: string): RunnerRecord | null {
    const needle = tag.trim().toLowerCase()
    if (!needle) return null
    return this.items.find((r) => r.tags.some((t) => t.toLowerCase() === needle)) ?? null
  }

  /** Every declared tag, deduped and sorted for stable copy (tool descriptions / error text). */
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

  /** True when the feature can offer its tools: enabled AND at least one endpoint configured (rule 40). */
  isUsable(): boolean {
    return this.items.length > 0
  }
}

export const kRunnerRegistry = lazyInit<RunnerRegistry>(() => new RunnerRegistry())