/**
 * System prompt kind module for the unified YAML transfer (rule 38 + rule 35 single-prompt rewrite):
 * documents of `kind: v1/system_prompt` carrying the singleton `{ value }` (the raw prompt text - it is
 * not a secret, so it always ships in full; the editor's `# {{var}}` comment block is decoration and is
 * never exported). The retired multi-entry shape (`{ id, name, content }`) fails this schema and is
 * skipped + reported per document, never partially applied.
 *
 * Singleton semantics: every accepted document overwrites the one stored prompt (plan "update"; the
 * import act is the confirmation, like app_settings). The exported document is always emitted exactly
 * once (the effective value when nothing is saved yet).
 */
import { z } from "zod"
import { kSystemPromptStore } from "./system-prompts"
import { KIND_SYSTEM_PROMPT, renderStream, type KindValidation } from "./transfer"

export const SYSTEM_PROMPT_DOC_KIND = KIND_SYSTEM_PROMPT

const promptSpecSchema = z.object({
  value: z.string().min(1, "cannot be empty").refine((v) => v.trim().length > 0, "cannot be empty"),
})

/** Render the singleton document from the current effective value. */
export function renderSystemPromptsYaml(): string {
  return renderStream([{ kind: SYSTEM_PROMPT_DOC_KIND, spec: { value: kSystemPromptStore().effectiveValue() } }])
}

/** Singleton entry: schema check + self-contained apply thunk (always an update). */
export function promptTransfer(spec: unknown): KindValidation {
  const parsed = promptSpecSchema.safeParse(spec)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const at = issue?.path?.length ? ` at ${issue.path.join(".")}` : ""
    return { message: `invalid system_prompt document${at}: ${issue?.message ?? "schema mismatch"} (expected { value: string })` }
  }
  return {
    plan: () => "update",
    apply: async () => {
      await kSystemPromptStore().setValue(parsed.data.value)
      return "updated" as const
    },
  }
}
