/**
 * Transfer registry (rule 38 composition root): assembles the eight kind modules into the engine's module map,
 * exposes per-surface stream renderers (single-kind pages and the Settings "Export all data" bundle) and binds
 * each page's accepted-kind set for file / text import.
 *
 * Backup stream order (frozen): providers -> git credentials -> system prompts -> skills -> app settings ->
 * runner CA -> runner registry. One `v1/app_settings` document is ALWAYS emitted (singleton); empty registries emit no
 * documents of their kind (so no `v1/tls_ca` document until a CA exists, no `v1/runner` document until an endpoint is
 * configured). `includeSecrets` (the export dialog checkbox, default OFF) switches the provider key / credential
 * password/token/private key/passphrase / runner token from `-- DEDUCTED --` placeholders to plaintext values;
 * `public_key` is plain text regardless. The staged backup file may therefore hold plaintext secrets until the 24h
 * cache sweep — the export dialog copy says so explicitly (share carefully).
 *
 * The v1/app_settings adapter lives here (not in a per-kind file): it's the only module whose "store" is the
 * valtio settings proxy + the disk snapshot in core/app-settings.ts; apply routes through state/settings so
 * every changed key lands via its persisting setter (rule 31). Multiple app_settings documents in one stream:
 * last one wins (documents apply in stream order).
 */
import {
  KIND_APP_SETTINGS,
  KIND_GIT_CREDENTIAL,
  KIND_PROVIDER,
  KIND_RUNNER,
  KIND_SKILL,
  KIND_SYSTEM_PROMPT,
  KIND_TLS_CA,
  KIND_AGENT_MODE,
  loadStream,
  readOutcome,
  renderStream,
  type KindAdapter,
  type KindValidation,
  type LoadedStream,
  type TransferReport,
} from "./transfer"
import { AppSettingsSpecSchema, type AppSettingsSpec } from "./app-settings"
import { providerTransfer, renderProvidersYaml } from "./providers-transfer"
import { gitCredTransfer, renderGitCredsYaml } from "./git-cred-transfer"
import { promptTransfer, renderSystemPromptsYaml } from "./prompts-transfer"
import { skillTransfer, renderSkillsYaml } from "./skills-transfer"
import { tlsCaTransfer, renderTlsCaYaml } from "./runner-tls-transfer"
import { runnerTransfer, renderRunnersYaml } from "./runners-transfer"
import { agentModeTransfer, renderAgentModesYaml } from "./agent-modes-transfer"
import { applyImportedAppSettings, appSettingsSnapshot } from "../state/settings"

export { TransferAbortError } from "./transfer"
export type { TransferReport, LoadedStream, LoadedDoc, KindAdapter, ApplyOutcome } from "./transfer"
export {
  DEDUCTED,
  KIND_APP_SETTINGS,
  KIND_GIT_CREDENTIAL,
  KIND_PROVIDER,
  KIND_SKILL,
  KIND_SYSTEM_PROMPT,
  KIND_TLS_CA,
  KIND_RUNNER,
  ALL_KINDS,
  planCounts,
  renderStream,
  readOutcome,
  stageTransferYaml,
  readTransferFile,
  isDeducted,
} from "./transfer"
export { PROVIDERS_DOC_KIND, renderProvidersYaml } from "./providers-transfer"
export { GIT_CRED_DOC_KIND, renderGitCredsYaml } from "./git-cred-transfer"
export { SYSTEM_PROMPT_DOC_KIND, renderSystemPromptsYaml } from "./prompts-transfer"
export { SKILL_DOC_KIND, renderSkillsYaml } from "./skills-transfer"
export { TlsCaSpecSchema, renderTlsCaYaml } from "./runner-tls-transfer"
export { RUNNER_DOC_KIND, renderRunnersYaml } from "./runners-transfer"
export { AGENT_MODE_DOC_KIND, renderAgentModesYaml } from "./agent-modes-transfer"

/** The engine's router table: every live kind maps to its validate/apply adapter. */
export const TRANSFER_MODULES: Record<string, KindAdapter> = {
  [KIND_PROVIDER]: { validate: providerTransfer },
  [KIND_GIT_CREDENTIAL]: { validate: gitCredTransfer },
  [KIND_SYSTEM_PROMPT]: { validate: promptTransfer },
  [KIND_SKILL]: { validate: skillTransfer },
  [KIND_APP_SETTINGS]: { validate: appSettingsTransfer },
  [KIND_TLS_CA]: { validate: tlsCaTransfer },
  [KIND_RUNNER]: { validate: runnerTransfer },
  [KIND_AGENT_MODE]: { validate: agentModeTransfer },
}

function appSettingsTransfer(spec: unknown): KindValidation {
  const parsed = AppSettingsSpecSchema.safeParse(spec)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const at = issue?.path?.length ? ` at ${issue.path.join(".")}` : ""
    return { message: `invalid app_settings document${at}: ${issue?.message ?? "schema mismatch"}` }
  }
  const data = parsed.data as AppSettingsSpec
  // completion_notifications / runner_enabled / auto_approve_writes never count as applicable: import never
  // applies them (rules 39/40 - enabling requires a local interactive act; auto_approve_writes is retired and
  // read by nothing), so a document carrying only those keys has nothing to apply.
  const applicableKeys = (
    [
      "theme_mode",
      "reasoning_mode",
      "font_scale",
      "experimental_auto_nudge",
      "experimental_nudge_text",
    ] as const
  ).filter((k) => data[k] !== undefined)
  if (applicableKeys.length === 0) {
    return {
      message:
        data.completion_notifications !== undefined
          ? "spec carries only completion_notifications, which import never applies (enable notifications in Settings)"
          : data.runner_enabled !== undefined || data.auto_approve_writes !== undefined
            ? "spec carries only retired keys (runner_enabled / auto_approve_writes), which nothing reads anymore"
            : "spec carries none of theme_mode / reasoning_mode / font_scale / experimental_auto_nudge / experimental_nudge_text",
    }
  }
  return {
    // Singleton: app settings always overwrite the current ones (the import act is the confirmation, rule 38)
    plan: () => "update",
    apply: async () => {
      applyImportedAppSettings(data)
      return "updated"
    },
  }
}

/** Settings-page stream: current on-disk values rendered as the one singleton document. */
export function renderAppSettingsYaml(): string {
  return renderStream([{ kind: KIND_APP_SETTINGS, spec: appSettingsSnapshot() }])
}

/** Full backup for a surface: `accepted` kinds only (per-kind pages pass one kind; Settings passes all eight). */
export async function renderAcceptedYaml(accepted: readonly string[], includeSecrets: boolean): Promise<string> {
  const parts: string[] = []
  if (accepted.includes(KIND_PROVIDER)) parts.push(await renderProvidersYaml(includeSecrets))
  if (accepted.includes(KIND_GIT_CREDENTIAL)) parts.push(await renderGitCredsYaml(includeSecrets))
  if (accepted.includes(KIND_SYSTEM_PROMPT)) parts.push(renderSystemPromptsYaml())
  if (accepted.includes(KIND_SKILL)) parts.push(renderSkillsYaml())
  // app settings is a singleton emitted only by the full backup (accepted must name the kind): exactly one
  // doc; a stream carrying several applies in order (last one wins)
  if (accepted.includes(KIND_APP_SETTINGS)) parts.push(renderAppSettingsYaml())
  // the runner CA (rule 40): emitted only when a CA exists, and only for the full backup
  if (accepted.includes(KIND_TLS_CA)) parts.push(await renderTlsCaYaml(includeSecrets))
  // the runner registry (rule 40): one document per entry, token deduced unless secrets are included
  if (accepted.includes(KIND_RUNNER)) parts.push(await renderRunnersYaml(includeSecrets))
  // agent modes: one document per custom mode (built-ins are never exported); no secrets in this kind
  if (accepted.includes(KIND_AGENT_MODE)) parts.push(renderAgentModesYaml())
  return parts.join("")
}

/** Side-effect-free precheck for the TextEditor validate step and the file flow (returns parsed docs). */
export function precheckYamlFor(accepted: readonly string[], text: string): LoadedStream {
  const accept = (kind: string) => accepted.includes(kind)
  return loadStream(text, accept, TRANSFER_MODULES)
}

/**
 * Apply a precheck result (validate already accepted the kinds — same modules, same order).
 * `skipUpdates` (the confirm dialog's "Import, skip existing" mode) drops every document whose plan says
 * it would UPDATE an existing entry; those count as skipped so the outcome toast accounts for them.
 */
export async function applyLoaded(loaded: LoadedStream, opts?: { skipUpdates?: boolean }): Promise<TransferReport> {
  const report: TransferReport = { created: 0, updated: 0, skipped: loaded.skipped, errors: [...loaded.errors] }
  for (const doc of loaded.docs) {
    if (opts?.skipUpdates && doc.plan?.() === "update") {
      report.skipped++
      continue
    }
    try {
      const { result, warning } = readOutcome(await doc.apply())
      if (result === "created") report.created++
      else report.updated++
      // Same contract as the engine loop: a warning is applied-but-reported, never a hard failure.
      if (warning) report.errors.push(`document #${doc.index + 1} (${doc.kind}): ${warning}`)
    } catch (err: any) {
      report.errors.push(`document #${doc.index + 1} (${doc.kind}): ${String(err?.message ?? err)}`)
    }
  }
  return report
}
