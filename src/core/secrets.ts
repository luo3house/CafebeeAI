/**
 * SecretStore: API keys and custom Header secrets, one EncryptedStorage entry per provider.
 * Storage: react-native-encrypted-storage (Android Keystore-backed EncryptedSharedPreferences / iOS Keychain).
 * Key scheme: `v1_provider_{provider-id}_secret`; `v1_provider_ids` holds the JSON manifest of ids that own a secret
 * (the native module cannot enumerate keys, so the manifest mirrors what load() restores).
 * The legacy plaintext <AppRoot>/secrets.json is a deliberate breaking change: it is deleted on load, keys must be re-entered.
 *
 * HARD RULE — never call `EncryptedStorage.clear()` here. The same store also holds the git credential secrets
 * (`v1_git_{id}_secret`), the runner tokens (`v1_runner_{id}_secret`) and the runner CA/leaf private keys
 * (`v1_runner_ca_key` / `v1_runner_leaf_{id}_key`). A whole-store wipe silently destroyed all of them
 * ("runner token / git token suddenly empty right after a Provider edit"), and only the provider namespace
 * was ever re-persisted. Orphan cleanup is therefore per-key only.
 */
import EncryptedStorage from "react-native-encrypted-storage"
import { joinPath, appRootPath, exists, unlink } from "./fs"
import type { LLMProvider } from "./providers"
import { lazyInit } from "./lazy"

export interface ProviderSecrets {
  apiKey?: string
  headers?: Record<string, string>
}

export function providerSecretKey(providerId: string): string {
  return `v1_provider_${providerId}_secret`
}

/** Manifest of provider ids that have a stored secret (the only enumerable index into EncryptedStorage) */
const IDS_KEY = "v1_provider_ids"

function secretsEmpty(s: ProviderSecrets): boolean {
  return !s.apiKey && !Object.values(s.headers ?? {}).some((v) => !!v)
}

/**
 * A single key read. `secrets: null` means "nothing is stored"; `ok: false` means the read FAILED and the
 * stored value is UNKNOWN. A failure must never be reported as "empty" — that is exactly how a transient
 * error used to escalate into a permanent deletion (merge against an unknown base, then remove()).
 */
type SecretRead = { ok: true; secrets: ProviderSecrets | null } | { ok: false }

class SecretStore {
  private cache: Record<string, ProviderSecrets> = {}
  private ids: string[] = []
  /** True once the manifest has been read at least once; only then may an index be persisted (B2). */
  private indexReady = false
  /** The manifest payload currently on disk — used to skip redundant index writes. */
  private indexFingerprint = ""
  /** An index update that had to be deferred because `indexReady` was false. */
  private indexDirty = false
  /** Single serial critical section for load/set/remove/rebuild, so their index writes can never interleave. */
  private chain: Promise<unknown> = Promise.resolve()

  /** Run `fn` as the next and only critical section. A rejection does not poison the chain. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async load(): Promise<void> {
    return this.serial(async () => {
      if (this.indexReady) return
      await this.doLoad()
    })
  }

  private async doLoad(): Promise<void> {
    // Breaking change (by design): plaintext secrets.json is retired — remove any leftover from old builds.
    try {
      const legacy = joinPath(appRootPath(), "secrets.json")
      if (await exists(legacy)) await unlink(legacy)
    } catch {
      // best-effort cleanup, never blocks startup
    }
    const readIds = await this.readManifest()
    if (readIds === null) {
      // The index could not be read. Keep the current in-memory state and NEVER persist a fabricated manifest
      // over the real one: writing `[]` here would make every stored secret unreachable on the next boot.
      return
    }
    // Ids registered while the index was unreadable must survive: they were never persisted and would
    // otherwise silently become unreachable once a later load succeeds.
    const merged = [...readIds]
    for (const id of this.ids) if (!merged.includes(id)) merged.push(id)
    const cache: Record<string, ProviderSecrets> = {}
    for (const id of merged) {
      const secrets = await this.read(id)
      if (secrets) cache[id] = secrets
    }
    this.ids = merged
    this.cache = cache
    this.indexReady = true
    this.indexFingerprint = JSON.stringify(readIds)
    await this.writeManifest()
  }

  /** `null` = the index could not be read (do not overwrite it); `[]` = genuinely empty or corrupt-but-rebuildable. */
  private async readManifest(): Promise<string[] | null> {
    let raw: string | null
    try {
      raw = await EncryptedStorage.getItem(IDS_KEY)
    } catch {
      return null
    }
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []
    } catch {
      // Corrupt payload: it holds nothing usable, so rebuilding the index from scratch is the right move.
      return []
    }
  }

  private async writeManifest(): Promise<void> {
    if (!this.indexReady) {
      // B2: never persist an index derived from an unreadable manifest.
      this.indexDirty = true
      return
    }
    const payload = JSON.stringify(this.ids)
    if (payload === this.indexFingerprint) {
      this.indexDirty = false
      return
    }
    await EncryptedStorage.setItem(IDS_KEY, payload)
    this.indexFingerprint = payload
    this.indexDirty = false
  }

  private async readEntry(providerId: string): Promise<SecretRead> {
    let raw: string | null
    try {
      raw = await EncryptedStorage.getItem(providerSecretKey(providerId))
    } catch {
      return { ok: false }
    }
    if (!raw) return { ok: true, secrets: null }
    try {
      const parsed = JSON.parse(raw) as ProviderSecrets
      return { ok: true, secrets: parsed && typeof parsed === "object" ? parsed : null }
    } catch {
      // Corrupt value: nothing usable is in there, so treating it as absent cannot lose data.
      return { ok: true, secrets: null }
    }
  }

  private async read(providerId: string): Promise<ProviderSecrets | null> {
    const res = await this.readEntry(providerId)
    return res.ok ? res.secrets : null
  }

  private async dropKey(providerId: string): Promise<void> {
    try {
      await EncryptedStorage.removeItem(providerSecretKey(providerId))
    } catch {
      // key may not exist
    }
    delete this.cache[providerId]
  }

  /** Caller must already hold the serial section. */
  private async ensureIndexLoaded(): Promise<void> {
    if (this.indexReady) return
    await this.doLoad()
  }

  get(providerId: string): ProviderSecrets {
    return this.cache[providerId] ?? {}
  }

  /** Async read for callers (the provider form hydration) — falls back to EncryptedStorage, keeping the memory cache authoritative after load. */
  async loadSecret(providerId: string): Promise<ProviderSecrets> {
    if (this.cache[providerId]) return this.cache[providerId]
    const res = await this.readEntry(providerId)
    const fresh = res.ok ? res.secrets : null
    if (fresh && !Object.prototype.hasOwnProperty.call(this.cache, providerId)) this.cache[providerId] = fresh
    return fresh ?? {}
  }

  /**
   * Strict read for callers that must tell "no secret stored" from "the read failed" (the provider form's
   * hydration gate): `ok: false` means the stored value is UNKNOWN and a save must not overwrite it.
   */
  async loadSecretChecked(providerId: string): Promise<{ ok: true; secrets: ProviderSecrets } | { ok: false }> {
    const res = await this.readEntry(providerId)
    if (!res.ok) return { ok: false }
    if (res.secrets && !Object.prototype.hasOwnProperty.call(this.cache, providerId)) this.cache[providerId] = res.secrets
    return { ok: true, secrets: res.secrets ?? {} }
  }

  /**
   * Merge a partial secret into the stored one (A3). `undefined` means "leave the stored value alone"; only an
   * explicitly supplied value replaces it, and a blank string / empty map clears that field. This is what lets
   * the provider form send a deliberately-cleared API key without also being able to erase one by accident.
   *
   * Throws when the stored value cannot be read — silently merging against an unknown base is exactly how an
   * existing key used to be deleted.
   */
  async set(providerId: string, payload: ProviderSecrets): Promise<void> {
    return this.serial(async () => {
      await this.ensureIndexLoaded()
      const res = await this.readEntry(providerId)
      if (!res.ok) throw new Error("The stored secret could not be read, so nothing was changed. Please try again.")
      const prev = res.secrets ?? {}
      const next: ProviderSecrets = {
        apiKey: payload.apiKey !== undefined ? payload.apiKey.trim() || undefined : prev.apiKey || undefined,
        headers: payload.headers !== undefined ? payload.headers : prev.headers,
      }
      if (secretsEmpty(next)) {
        await this.dropKey(providerId)
        this.ids = this.ids.filter((x) => x !== providerId)
        await this.writeManifest()
        return
      }
      await EncryptedStorage.setItem(providerSecretKey(providerId), JSON.stringify(next))
      this.cache[providerId] = next
      if (!this.ids.includes(providerId)) this.ids.push(providerId)
      await this.writeManifest()
    })
  }

  async remove(providerId: string): Promise<void> {
    return this.serial(async () => {
      await this.ensureIndexLoaded()
      await this.dropKey(providerId)
      this.ids = this.ids.filter((x) => x !== providerId)
      await this.writeManifest()
    })
  }

  /**
   * Rebuild the secret storage against the live provider list (update / delete / import all best-effort call this):
   * read each live provider's secret directly by key (authoritative), then delete ONLY the keys that are known to
   * be orphans. The whole store is never cleared — see the HARD RULE at the top of this file.
   *
   * A key whose read FAILS is not an orphan: the sweep aborts instead of deleting a value it could not read.
   * Providers without a stored secret are simply "not configured" and untouched.
   * Never throws: a failed rebuild must not roll back the already-persisted provider change.
   */
  async rebuild(providerIds: string[]): Promise<void> {
    return this.serial(async () => {
      try {
        await this.ensureIndexLoaded()
        const keep = new Map<string, ProviderSecrets>()
        for (const id of providerIds) {
          const res = await this.readEntry(id)
          if (!res.ok) {
            console.warn("Secret storage rebuild aborted: a stored secret could not be read")
            return
          }
          if (res.secrets && !secretsEmpty(res.secrets)) keep.set(id, res.secrets)
        }
        // Known keys = the manifest plus the live ids. Anything known but not kept is an orphan; a key missing
        // from both cannot be discovered (the store cannot enumerate), which is the accepted residual vs. wiping
        // every other namespace in the process.
        const known = new Set<string>([...this.ids, ...providerIds])
        for (const id of known) {
          if (keep.has(id)) continue
          await this.dropKey(id)
        }
        const cache: Record<string, ProviderSecrets> = {}
        const ids: string[] = []
        for (const id of providerIds) {
          const secrets = keep.get(id)
          if (!secrets) continue
          await EncryptedStorage.setItem(providerSecretKey(id), JSON.stringify(secrets))
          cache[id] = secrets
          ids.push(id)
        }
        this.cache = cache
        this.ids = ids
        await this.writeManifest()
      } catch (err) {
        console.warn("Secret storage rebuild failed", err)
      }
    })
  }

  buildHeaders(provider: LLMProvider, extra: Record<string, string> = {}, override?: ProviderSecrets): Record<string, string> {
    const secrets = override ?? this.get(provider.id)
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...extra,
    }
    if (secrets.apiKey) headers.authorization = `Bearer ${secrets.apiKey}`
    for (const [k, v] of Object.entries(secrets.headers ?? {})) {
      if (v) headers[k] = v
    }
    return headers
  }
}

export const kSecretStore = lazyInit<SecretStore>(() => new SecretStore())
