/**
 * `v1/tls_ca` transfer kind (rule 38): the app-owned runner CA travels in the global backup stream (D9).
 *
 * What this document can and cannot do - stated here because it is the single most misunderstood part:
 * importing it restores the ability to SIGN leaves. It does NOT install anything into Android's trust store
 * (this app never asks the OS to trust the CA: trust is the pinned public key inside the runner HTTP module,
 * rule 40). A fresh device therefore imports the CA and then re-issues leaves; the runner keeps working with the
 * leaves it already has, because they still chain to the same CA.
 *
 * Secret handling follows the engine contract: `ca_key_pem` is exported as `-- DEDUCTED --` unless the export
 * dialog's "Include secrets" checkbox opts in, and on import the sentinel / an absent field / an empty string all
 * mean "keep the stored key" rather than "clear it".
 *
 * The one degraded outcome that must not pass silently: when the document carries no usable key AND this device
 * has no stored key either, the CA record lands but cannot sign anything, and the failure would otherwise only
 * surface much later at issueLeaf time. `apply` therefore reports a warning (engine `ApplyOutcome`) - the import
 * still succeeds, the report dialog names the document. See the AGENTS.md gotcha for the full reasoning.
 *
 * Leaf certificates are NOT part of any document (D24): a leaf is bound to one IP that will change, and
 * re-issuing is local and free.
 */
import { z } from "zod"
import { DEDUCTED, isDeducted, renderStream, type KindValidation } from "./transfer"
import { kRunnerCaStore } from "./runner-ca"
import { CA_NAME_MAX } from "./runner-ca"
import { commonNameFromCertPem, privateKeyB64FromPem } from "./runner-tls"

export const KIND_TLS_CA = "v1/tls_ca"

export const TlsCaSpecSchema = z.object({
  /** Common Name of the CA (also the leaf issuer). Absent = read from the certificate. */
  common_name: z.string().trim().max(CA_NAME_MAX).optional(),
  /** The CA certificate, always plain text (public material) */
  ca_pem: z.string().min(1, { error: "ca_pem cannot be empty" }),
  /** Private key PEM; `-- DEDUCTED --` (or absent/empty) keeps the stored key */
  ca_key_pem: z.string().optional(),
  key_algorithm: z.literal("p256").optional(),
  not_before: z.string().optional(),
  not_after: z.string().optional(),
})

export type TlsCaSpec = z.infer<typeof TlsCaSpecSchema>

/** Render the current CA as one document, or "" when there is none (an empty registry emits nothing). */
export async function renderTlsCaYaml(includeSecrets: boolean): Promise<string> {
  const store = kRunnerCaStore()
  const ca = store.getCa()
  if (!ca) return ""
  const keyPem = includeSecrets ? await store.caKeyPem() : null
  const spec: Record<string, unknown> = {
    common_name: ca.commonName,
    ca_pem: ca.certPem,
    ca_key_pem: keyPem ?? DEDUCTED,
    key_algorithm: "p256",
    not_before: ca.notBefore,
    not_after: ca.notAfter,
  }
  // Same renderer as every other kind (rule 38): one `---`-separated stream shape across the whole backup.
  return renderStream([{ kind: KIND_TLS_CA, spec }])
}

/**
 * Validate one `v1/tls_ca` document and return an apply thunk.
 * Only ONE CA can exist: this is a singleton document (several in one stream apply in order, last one wins).
 */
export function tlsCaTransfer(spec: unknown): KindValidation {
  const parsed = TlsCaSpecSchema.safeParse(spec)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const at = issue?.path?.length ? ` at ${issue.path.join(".")}` : ""
    return { message: `invalid tls_ca document${at}: ${issue?.message ?? "schema mismatch"}` }
  }
  const data = parsed.data

  if (!data.ca_pem.includes("BEGIN CERTIFICATE")) {
    return { message: "ca_pem is not a PEM certificate (missing -----BEGIN CERTIFICATE-----)" }
  }
  // The CN is never trusted from the document when the certificate carries one: the leaf issuer has to match the
  // CA subject exactly or chain building fails at TLS time, where the error is far harder to read.
  const fromCert = commonNameFromCertPem(data.ca_pem)
  const commonName = fromCert ?? data.common_name?.trim()
  if (!commonName) return { message: "could not determine the CA common name (pass common_name explicitly)" }

  let privateKeyB64: string | null | undefined
  if (isDeducted(data.ca_key_pem)) {
    privateKeyB64 = undefined // sentinel = keep whatever key is already stored
  } else if (data.ca_key_pem && data.ca_key_pem.trim()) {
    try {
      privateKeyB64 = privateKeyB64FromPem(data.ca_key_pem)
    } catch (err: any) {
      return { message: `ca_key_pem is unusable: ${String(err?.message ?? err)}` }
    }
  } else {
    privateKeyB64 = undefined // absent / empty = unspecified, same as the sentinel
  }

  return {
    // Singleton: a CA already on this device means this document overwrites it
    plan: () => (kRunnerCaStore().hasCa() ? "update" : "create"),
    apply: async () => {
      const store = kRunnerCaStore()
      const existed = store.hasCa()
      await store.adoptCa({
        commonName,
        certPem: data.ca_pem.trim(),
        notBefore: data.not_before,
        notAfter: data.not_after,
        privateKeyB64,
      })
      const result = existed ? "updated" : "created"
      // No key in the document and none stored either -> the imported CA cannot sign a leaf. Report it, do not
      // fail it: the certificate record is still worth restoring, and the user needs to know what is missing.
      if (!privateKeyB64 && !(await store.caKeyB64())) {
        return {
          result,
          warning:
            "ca_key_pem was not included and this device has no CA private key - this CA cannot sign certificates until you regenerate it",
        }
      }
      return result
    },
  }
}