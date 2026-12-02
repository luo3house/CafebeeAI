/**
 * Runner CA + leaf store (rule 40, D13/D14/D24).
 *
 * Shape follows the repo's rule-29 contract: PUBLIC material (the CA certificate, each leaf certificate, SANs,
 * validity windows) lives in `<appRoot>/runner-ca.json` with atomic writes, while PRIVATE material (the CA signing
 * key, each leaf private key) lives one EncryptedStorage entry per object under `v1_runner_ca_key` /
 * `v1_runner_leaf_{id}_key`. That keeps the file readable without exposing key material, and keeps the CA key on
 * the device only.
 *
 * Consequences that are deliberate and must not be "fixed":
 * - Re-generating the CA invalidates every leaf ever signed (they no longer chain to the new CA). The old leaf
 *   records are MARKED invalid, never deleted, so the user can see what needs re-issuing (D24).
 * - Leaves are NOT part of any backup: a leaf is bound to one IP that will change, and re-issuing is local and
 *   free. Only the CA travels in the `v1/tls_ca` transfer document (rule 38).
 * - Nothing here talks to Android's trust store. Trust is the pinned CA public key inside
 *   `packages/react-native-runner-http`; see `core/runner-tls.ts`.
 */
import EncryptedStorage from "react-native-encrypted-storage"
import { appRootPath, atomicWriteText, exists, joinPath, readText } from "./fs"
import { lazyInit } from "./lazy"
import { uuid32 } from "./uuid"
import {
  CA_VALID_DAYS,
  LEAF_VALID_DAYS,
  LEAF_VALID_DAYS_MAX,
  base64ToBytes,
  createCa,
  createLeaf,
  isExpired,
  isIpv4,
  privateKeyPemFromB64,
  type GeneratedCertificate,
} from "./runner-tls"

export interface RunnerCaPublic {
  /** The CA's own CN - also the leaf `issuer` */
  commonName: string
  certPem: string
  notBefore: string
  notAfter: string
  createdAt: number
}

export interface RunnerLeaf {
  id: string
  name: string
  /** IP address or hostname carried as the leaf's single SAN (D30: one value, no multi-SAN) */
  san: string
  certPem: string
  notBefore: string
  notAfter: string
  createdAt: number
  /** Marked when the CA that signed it was replaced; re-sign to clear it */
  invalidated: boolean
}

interface StoreDoc {
  kind: string
  ca: RunnerCaPublic | null
  leaves: RunnerLeaf[]
}

const CA_KEY_SLOT = "v1_runner_ca_key"
const LEAF_KEY_PREFIX = "v1_runner_leaf_"

export const LEAF_NAME_MAX = 48
export const CA_NAME_MAX = 64

function storePath(): string {
  return joinPath(appRootPath(), "runner-ca.json")
}

function leafKeySlot(id: string): string {
  return `${LEAF_KEY_PREFIX}${id}_key`
}

function validLeaf(value: unknown): value is RunnerLeaf {
  const leaf = value as RunnerLeaf
  return (
    !!leaf &&
    typeof leaf.id === "string" &&
    typeof leaf.name === "string" &&
    typeof leaf.san === "string" &&
    typeof leaf.certPem === "string" &&
    typeof leaf.notAfter === "string"
  )
}

function validCa(value: unknown): value is RunnerCaPublic {
  const ca = value as RunnerCaPublic
  return !!ca && typeof ca.commonName === "string" && typeof ca.certPem === "string" && typeof ca.notAfter === "string"
}

/** PEM pair the user pastes into the runner host. */
export interface LeafBundle {
  certPem: string
  keyPem: string
}

class RunnerCaStore {
  private ca: RunnerCaPublic | null = null
  private leaves: RunnerLeaf[] = []

  async load(): Promise<void> {
    try {
      if (!(await exists(storePath()))) return
      const doc = JSON.parse(await readText(storePath())) as Partial<StoreDoc>
      this.ca = validCa(doc?.ca) ? (doc.ca as RunnerCaPublic) : null
      const leaves = Array.isArray(doc?.leaves) ? doc.leaves : []
      this.leaves = leaves.filter(validLeaf)
    } catch {
      this.ca = null
      this.leaves = []
    }
  }

  private async persist(): Promise<void> {
    const doc: StoreDoc = { kind: "v1/runner_ca", ca: this.ca, leaves: this.leaves }
    await atomicWriteText(storePath(), JSON.stringify(doc, null, 2))
  }

  /* ---------------------------------------------------------------- CA */

  getCa(): RunnerCaPublic | null {
    return this.ca
  }

  hasCa(): boolean {
    return this.ca !== null
  }

  caExpired(): boolean {
    return this.ca ? isExpired(this.ca.notAfter) : false
  }

  /**
   * Create (or replace) the CA. Replacing is destructive for every existing leaf, so the CALLER must confirm
   * first - this method only performs it (no dialog here; rule 1 keeps UI in the screens).
   */
  async generateCa(commonName: string): Promise<RunnerCaPublic> {
    const name = commonName.trim() || "CafebeeAI Runner CA"
    const generated: GeneratedCertificate = createCa(name, CA_VALID_DAYS)
    const record: RunnerCaPublic = {
      commonName: name,
      certPem: generated.certPem,
      notBefore: generated.notBefore,
      notAfter: generated.notAfter,
      createdAt: Date.now(),
    }
    const replaced = this.ca !== null
    this.ca = record
    if (replaced) this.leaves = this.leaves.map((leaf) => ({ ...leaf, invalidated: true }))
    await this.persist()
    await EncryptedStorage.setItem(CA_KEY_SLOT, generated.privateKeyB64)
    return record
  }

  /** CA private key as a real PKCS#8 PEM, for the export path. Null when no CA exists. */
  async caKeyPem(): Promise<string | null> {
    const b64 = await this.readSecret(CA_KEY_SLOT)
    if (!b64) return null
    try {
      return privateKeyPemFromB64(b64)
    } catch {
      return null
    }
  }

  /** Raw base64 scalar - what `createLeaf` needs. */
  private async caSigningKey(): Promise<string | null> {
    return this.readSecret(CA_KEY_SLOT)
  }

  /* ---------------------------------------------------------------- leaves */

  listLeaves(): RunnerLeaf[] {
    return this.leaves
  }

  getLeaf(id: string): RunnerLeaf | undefined {
    return this.leaves.find((leaf) => leaf.id === id)
  }

  /** Effective state for the list: invalidated beats expired for the label priority. */
  leafState(leaf: RunnerLeaf): "valid" | "expired" | "invalid" {
    if (leaf.invalidated) return "invalid"
    return isExpired(leaf.notAfter) ? "expired" : "valid"
  }

  /** Leaf cert + key for pasting into the runner. Null when the key entry is gone. */
  async leafBundle(id: string): Promise<LeafBundle | null> {
    const leaf = this.getLeaf(id)
    if (!leaf) return null
    const keyPem = await this.readSecret(leafKeySlot(id))
    return keyPem ? { certPem: leaf.certPem, keyPem } : null
  }

  /**
   * Issue a leaf signed by the current CA. Requires a CA (the UI disables the action otherwise). Re-signing an
   * existing record replaces its cert/key and clears `invalidated`, keeping the id so runner bindings survive.
   */
  async issueLeaf(input: { name: string; san: string; days?: number; id?: string }): Promise<RunnerLeaf> {
    if (!this.ca) throw new Error("Generate the runner CA before issuing leaf certificates.")
    const signingKey = await this.caSigningKey()
    if (!signingKey) throw new Error("The CA private key is missing. Generate the CA again.")
    if (base64ToBytes(signingKey).length !== 32) {
      throw new Error("The stored CA key is unusable. Generate the CA again.")
    }
    const name = input.name.trim()
    const san = input.san.trim()
    if (!name) throw new Error("Certificate name cannot be empty.")
    if (name.length > LEAF_NAME_MAX) throw new Error(`Certificate name is too long (max ${LEAF_NAME_MAX} characters).`)
    if (!san) throw new Error("IP address or hostname cannot be empty.")
    if (!isIpv4(san) && !/^[A-Za-z0-9.-]+$/.test(san)) {
      throw new Error("Enter an IPv4 address or a hostname (no scheme, no path).")
    }
    const days = Math.max(1, Math.min(input.days ?? LEAF_VALID_DAYS, LEAF_VALID_DAYS_MAX))
    const generated = createLeaf(
      { commonName: this.ca.commonName, privateKeyB64: signingKey },
      { commonName: name, san, days }
    )

    const existing = input.id ? this.getLeaf(input.id) : undefined
    const record: RunnerLeaf = {
      id: existing?.id ?? uuid32(),
      name,
      san,
      certPem: generated.certPem,
      notBefore: generated.notBefore,
      notAfter: generated.notAfter,
      createdAt: Date.now(),
      invalidated: false,
    }
    this.leaves = existing ? this.leaves.map((leaf) => (leaf.id === record.id ? record : leaf)) : [...this.leaves, record]
    await this.persist()
    await EncryptedStorage.setItem(leafKeySlot(record.id), generated.keyPem)
    return record
  }

  async removeLeaf(id: string): Promise<void> {
    this.leaves = this.leaves.filter((leaf) => leaf.id !== id)
    await this.persist()
    try {
      await EncryptedStorage.removeItem(leafKeySlot(id))
    } catch {
      // slot may not exist
    }
  }

  /* ---------------------------------------------------------------- transfer (rule 38, `v1/tls_ca`) */

  /**
   * Replace the CA from a backup document. Leaves are deliberately untouched in their records but ALL become
   * `invalidated`, because the imported CA did not sign them.
   */
  async adoptCa(input: {
    commonName: string
    certPem: string
    notBefore?: string
    notAfter?: string
    privateKeyB64?: string | null
  }): Promise<void> {
    const now = new Date().toISOString()
    this.ca = {
      commonName: input.commonName.trim() || "CafebeeAI Runner CA",
      certPem: input.certPem,
      notBefore: input.notBefore ?? now,
      notAfter: input.notAfter ?? now,
      createdAt: Date.now(),
    }
    this.leaves = this.leaves.map((leaf) => ({ ...leaf, invalidated: true }))
    await this.persist()
    if (input.privateKeyB64) {
      await EncryptedStorage.setItem(CA_KEY_SLOT, input.privateKeyB64)
    }
  }

  async caKeyB64(): Promise<string | null> {
    return this.readSecret(CA_KEY_SLOT)
  }

  private async readSecret(slot: string): Promise<string | null> {
    try {
      const raw = await EncryptedStorage.getItem(slot)
      return raw && raw.trim() ? raw : null
    } catch {
      return null
    }
  }
}

export const kRunnerCaStore = lazyInit<RunnerCaStore>(() => new RunnerCaStore())