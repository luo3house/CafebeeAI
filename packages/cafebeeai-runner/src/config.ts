/**
 * Runner configuration: one JSON file on the host, read at startup, never written by the server.
 *
 * Deliberately a file rather than flags: the token and the TLS paths are long strings the human pastes once, and a
 * file is easier to keep out of shell history (`command line arguments are world-readable in /proc`).
 */
import { readFile } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"
import type { TemplateSpec } from "./env.js"

export interface RunnerConfig {
  /** Bind address; `0.0.0.0` when you want it reachable from the phone over the LAN */
  host: string
  port: number
  /** Leaf certificate + key PEM files signed by the app's CA (IP SAN = the address the app dials) */
  certPath: string
  keyPath: string
  /** Bearer token clients must send as `Authorization: Bearer <token>` */
  token: string
  /** Where environment workspaces are created */
  workspaceRoot: string
  /** Idle time after which an environment is destroyed */
  idleTtlMs: number
  /** Hard cap on concurrent environments; the least recently used idle one is evicted first */
  maxEnvs: number
  templates: Record<string, TemplateSpec>
}

const DEFAULTS = {
  host: "0.0.0.0",
  port: 8787,
  idleTtlMs: 30 * 60 * 1000,
  maxEnvs: 4,
} as const

function required(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`runner config: "${field}" is required`)
  }
  return value.trim()
}

/**
 * Load and validate. Paths are resolved relative to the config file's own directory, so the human can keep the
 * config, the leaf pair and the templates in one folder and move it as a unit.
 */
export async function loadConfig(configPath: string): Promise<RunnerConfig> {
  const abs = resolve(configPath)
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(abs, "utf8"))
  } catch (err) {
    throw new Error(`runner config: cannot read ${abs}: ${(err as Error).message}`)
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`runner config: ${abs} must contain a JSON object`)
  }
  const doc = raw as Record<string, unknown>
  const base = dirname(abs)
  const anchor = (value: string) => (isAbsolute(value) ? value : resolve(base, value))

  const templatesRaw = doc.templates
  const templates: Record<string, TemplateSpec> = {}
  if (templatesRaw !== undefined) {
    if (!templatesRaw || typeof templatesRaw !== "object" || Array.isArray(templatesRaw)) {
      throw new Error('runner config: "templates" must be an object keyed by template name')
    }
    for (const [name, spec] of Object.entries(templatesRaw as Record<string, unknown>)) {
      if (!name.trim()) throw new Error('runner config: template names cannot be empty')
      if (spec && typeof spec === "object" && !Array.isArray(spec)) {
        const rec = spec as Record<string, unknown>
        const entry: TemplateSpec = {}
        if (typeof rec.prescript === "string" && rec.prescript.trim()) {
          entry.prescript = anchor(rec.prescript.trim())
        }
        if (rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)) {
          const vars: Record<string, string> = {}
          for (const [key, value] of Object.entries(rec.env as Record<string, unknown>)) {
            if (typeof value === "string") vars[key] = value
          }
          entry.env = vars
        }
        templates[name] = entry
      } else {
        templates[name] = {}
      }
    }
  }

  const port = doc.port === undefined ? DEFAULTS.port : Number(doc.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('runner config: "port" must be an integer between 1 and 65535')
  }
  const idleTtlMs = doc.idleTtlMs === undefined ? DEFAULTS.idleTtlMs : Number(doc.idleTtlMs)
  if (!Number.isFinite(idleTtlMs) || idleTtlMs < 60_000) {
    throw new Error('runner config: "idleTtlMs" must be at least 60000 (one minute)')
  }
  const maxEnvs = doc.maxEnvs === undefined ? DEFAULTS.maxEnvs : Number(doc.maxEnvs)
  if (!Number.isInteger(maxEnvs) || maxEnvs < 1) {
    throw new Error('runner config: "maxEnvs" must be a positive integer')
  }

  return {
    host: typeof doc.host === "string" && doc.host.trim() ? doc.host.trim() : DEFAULTS.host,
    port,
    certPath: anchor(required(doc.certPath, "certPath")),
    keyPath: anchor(required(doc.keyPath, "keyPath")),
    token: required(doc.token, "token"),
    workspaceRoot: anchor(typeof doc.workspaceRoot === "string" && doc.workspaceRoot.trim() ? doc.workspaceRoot : "workspaces"),
    idleTtlMs,
    maxEnvs,
    templates,
  }
}