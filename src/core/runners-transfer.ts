/**
 * `v1/runner` transfer kind (rule 40): the runner registry rides the global backup stream.
 *
 * Why this exists: without it, moving to a new device silently empties the runner list (name / URL / tags live in
 * `runners.json`, which no other kind covers). The token travels under the same sentinel contract as a provider key -
 * `-- DEDUCTED --` unless the export dialog's "Include secrets" checkbox opted in - so a plain backup is safe to share
 * and a secrets backup is complete.
 *
 * Import matching follows the other per-entry kinds: a `spec.id` that already exists UPDATES that entry; a free id is
 * preserved (`createWithId`); no id creates a fresh one. Documents append in stream order - there is deliberately no
 * "replace the whole registry" mode, because that would delete entries the user added on this device.
 *
 * `template` does not exist any more: an environment is created empty and `before_script` is host configuration.
 */
import { z } from "zod"
import { DEDUCTED, ID_RE, isDeducted, KIND_RUNNER, renderStream, type KindValidation } from "./transfer"
import { kRunnerRegistry, RUNNER_NAME_MAX, RUNNER_TAG_MAX, RUNNER_TAGS_MAX, normalizeTags } from "./runners"

export const RUNNER_DOC_KIND = KIND_RUNNER

const runnerSpecSchema = z.object({
  id: z.string().regex(ID_RE, `id must match ${ID_RE.source}`).optional(),
  name: z.string().trim().min(1).max(RUNNER_NAME_MAX),
  base_url: z.string().trim().min(1).max(2048),
  tags: z.array(z.string().trim().min(1).max(RUNNER_TAG_MAX)).max(RUNNER_TAGS_MAX).optional(),
  /** Bearer token; `-- DEDUCTED --` (or absent/empty) keeps the stored value */
  token: z.string().max(4096).optional(),
})

/** A real (non-sentinel, non-blank) secret value - anything else means "unspecified". */
function realSecret(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (isDeducted(value)) return undefined
  return value.trim() || undefined
}

/** One export document per registry entry; `includeSecrets` toggles the plaintext token. */
async function runnerDoc(
  record: { id: string; name: string; baseUrl: string; tags: string[] },
  includeSecrets: boolean
): Promise<{ kind: string; spec: Record<string, unknown> }> {
  const stored = includeSecrets ? await kRunnerRegistry().tokenOf(record.id) : null
  const spec: Record<string, unknown> = {
    id: record.id,
    name: record.name,
    base_url: record.baseUrl,
    tags: record.tags,
    token: stored || DEDUCTED,
  }
  return { kind: RUNNER_DOC_KIND, spec }
}

/** Render the whole registry (empty registry emits nothing - no documents of this kind). */
export async function renderRunnersYaml(includeSecrets: boolean): Promise<string> {
  const items = kRunnerRegistry().list()
  if (!items.length) return ""
  const docs = await Promise.all(items.map((item) => runnerDoc(item, includeSecrets)))
  return renderStream(docs)
}

export function runnerTransfer(spec: unknown): KindValidation {
  const parsed = runnerSpecSchema.safeParse(spec)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const at = issue?.path?.length ? ` at ${issue.path.join(".")}` : ""
    return { message: `invalid runner document${at}: ${issue?.message ?? "schema mismatch"}` }
  }
  const data = parsed.data
  if (!/^https?:\/\/[^\s/]+/i.test(data.base_url)) {
    return { message: "base_url must start with http:// or https://" }
  }

  const tags = normalizeTags(data.tags ?? [])
  const token = realSecret(data.token)

  return {
    plan: () => (data.id && kRunnerRegistry().get(data.id) ? "update" : "create"),
    apply: async () => {
      const registry = kRunnerRegistry()
      const existing = data.id ? registry.get(data.id) : undefined
      const input = { name: data.name, baseUrl: data.base_url.replace(/\/+$/, ""), tags }
      if (existing) {
        // Undefined token = leave the stored secret alone (the sentinel/absent case must never clear it).
        await registry.update(existing.id, input, token ?? undefined)
        return "updated"
      }
      if (data.id) {
        await registry.createWithId(data.id, input)
        if (token) await registry.setToken(data.id, token)
        return "created"
      }
      await registry.create(input, token ?? "")
      return "created"
    },
  }
}