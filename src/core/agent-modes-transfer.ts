/**
 * Agent mode kind module for the unified YAML transfer (rule 38): documents of `kind: v1/agentmode`
 * carrying `{ id?, name, tools }` - one document per mode, no secrets (a permission map is not a secret),
 * exported verbatim. Built-in modes (reserved ids, see core/agent-modes.ts) are NEVER exported, and an
 * import document claiming a built-in id is rejected per row. `tools` values are the `deny | ask | approve`
 * enum; unknown tool KEYS are ignored (a document written by a future version with more tools imports
 * cleanly - those tools fall back to `ask` at match time) and missing keys mean `ask`. Names are unique
 * case-insensitively, so a name colliding with a different entry (stored or built-in) is an entry-level
 * error: skip + report, never renamed automatically.
 *
 * Matching: id hit -> update (rename when changed + replace tools); free id -> createWithId preserving it;
 * absent id -> create.
 */
import { z } from "zod"
import {
  AGENT_MODE_NAME_MAX,
  isBuiltinAgentModeId,
  kAgentModeStore,
  normalizeTools,
  type AgentModeTools,
} from "./agent-modes"
import { ID_RE, KIND_AGENT_MODE, renderStream, type KindValidation } from "./transfer"

export const AGENT_MODE_DOC_KIND = KIND_AGENT_MODE

const agentModeSpecSchema = z.object({
  id: z.string().regex(ID_RE, `id must match ${ID_RE.source}`).optional(),
  name: z.string().trim().min(1, "cannot be empty").max(AGENT_MODE_NAME_MAX),
  // Breaking change (2026-11-28): per-tool values are the deny/ask/approve enum, not booleans. A legacy
  // boolean document now fails this schema and is skipped + reported per document (kind name unchanged,
  // so the file is never treated as a foreign stream and aborted wholesale).
  tools: z.record(z.string(), z.enum(["deny", "ask", "approve"])),
})

type AgentModeSpec = z.infer<typeof agentModeSpecSchema>

function modeDoc(id: string, name: string, tools: AgentModeTools): { kind: string; spec: Record<string, unknown> } {
  return { kind: AGENT_MODE_DOC_KIND, spec: { id, name, tools } }
}

/** Render the custom rows only - built-ins are read-only policy shipped with the app. */
export function renderAgentModesYaml(): string {
  const docs = kAgentModeStore()
    .list()
    .filter((m) => !m.builtin)
    .map((m) => modeDoc(m.id, m.name, m.tools))
  return renderStream(docs)
}

/** Registry entry: schema check + self-contained apply thunk. */
export function agentModeTransfer(spec: unknown): KindValidation {
  const parsed = agentModeSpecSchema.safeParse(spec)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const at = issue?.path?.length ? ` at ${issue.path.join(".")}` : ""
    return { message: `invalid agentmode document${at}: ${issue?.message ?? "schema mismatch"}` }
  }
  const data: AgentModeSpec = parsed.data
  const tools = normalizeTools(data.tools as Record<string, unknown>)
  return {
    // A built-in id can never match a stored row (apply rejects it), so it plans as create
    plan: () => (data.id && !isBuiltinAgentModeId(data.id) && kAgentModeStore().get(data.id) ? "update" : "create"),
    apply: async () => {
      const store = kAgentModeStore()
      if (data.id && isBuiltinAgentModeId(data.id)) {
        throw new Error(`id "${data.id}" belongs to a built-in mode`)
      }
      const existing = data.id ? store.get(data.id) : undefined
      if (existing) {
        const renamed = existing.name.toLowerCase() !== data.name.toLowerCase()
        if (renamed && store.nameTaken(data.name, existing.id)) {
          throw new Error("a mode with this name already exists")
        }
        if (renamed) await store.rename(existing.id, data.name)
        await store.setTools(existing.id, tools)
        return "updated" as const
      }
      if (store.nameTaken(data.name)) {
        throw new Error("a mode with this name already exists")
      }
      if (data.id) await store.createWithId(data.id, data.name, tools)
      else await store.create(data.name, tools)
      return "created" as const
    },
  }
}
