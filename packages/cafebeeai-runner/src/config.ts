/**
 * Runner configuration: ONE flat YAML document.
 *
 * Location order: the `CONFIG_FILE` environment variable, then its `CAFEBEEAI_RUNNER_CONFIG` alias, then the
 * default `config.yaml` in the current working directory. Why env + file rather than flags: the token and the TLS
 * paths are long strings the human pastes once, and a file path on the command line is world-readable in `/proc`.
 * The default name means `npm run dev` and `node dist/runner.js` just work from the directory holding the config.
 *
 * Paths resolve relative to the CONFIG FILE's own directory, so the human can move `runner.config.yaml`, the leaf
 * pair and `workspaces/` around as one folder.
 */
import { readFile } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"
import { parse as parseYaml } from "yaml"
import { z } from "zod"

export interface RunnerConfig {
  listenHost: string
  listenPort: number
  /** false = plain HTTP (the app allows it explicitly); true = HTTPS with an app-signed leaf */
  sslEnabled: boolean
  /** Absolute path to the leaf certificate; null when TLS is off */
  sslCrtPath: string | null
  /** Absolute path to the leaf private key; null when TLS is off */
  sslKeyPath: string | null
  /** Single shared bearer secret (single-tenant by design) */
  token: string
  /** Absolute path where environment workspaces are created */
  workspaceRoot: string
  /** Idle time after which an environment is destroyed */
  idleTtlMs: number
  /** Hard cap on concurrent environments; the least recently used idle one is evicted first */
  maxEnvs: number
  /** Shell lines prepended to EVERY exec (empty array = nothing added) */
  beforeScript: string[]
}

/** Checked in this order; the first non-empty value wins. */
export const CONFIG_ENV_VARS = ["CONFIG_FILE", "CAFEBEEAI_RUNNER_CONFIG"] as const

/** Default config file name, resolved against the process working directory when no env var is set. */
export const DEFAULT_CONFIG_FILE = "config.yaml"

/**
 * The config path to load: `CONFIG_FILE`, then `CAFEBEEAI_RUNNER_CONFIG`, then `<cwd>/config.yaml`.
 * Never null - a missing default file is reported by `loadConfig` with the absolute path it looked at.
 */
export function configPathFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  for (const key of CONFIG_ENV_VARS) {
    const value = env[key]?.trim()
    if (value) return value
  }
  return resolve(DEFAULT_CONFIG_FILE)
}

/**
 * `ssl_enable` accepts the INTEGERS 1 and 0 only - `true`/`false` and the strings "1"/"0" are rejected on purpose.
 * A YAML booleans-vs-int confusion is exactly the kind of thing that silently turns TLS off, so it fails loudly and
 * names the fix. (Note this cannot be done with `z.coerce.number()`: `Number(true) === 1` would let `true` through.)
 */
const SslFlag = z.union([z.literal(0), z.literal(1)])

const RunnerConfigSchema = z.object({
  listen_host: z.string().trim().min(1).optional(),
  listen_port: z.number().int().min(1).max(65535).optional(),
  ssl_enable: SslFlag.optional(),
  ssl_crt: z.string().trim().min(1).optional(),
  ssl_key: z.string().trim().min(1).optional(),
  token: z.string().trim().min(1),
  workspace_root: z.string().trim().min(1).optional(),
  idle_ttl_min: z.number().int().min(1).optional(),
  max_envs: z.number().int().min(1).optional(),
  /**
   * Shell lines run before every exec (`sh -c` gets `set -e`, then these, then the command). Keep them cheap and
   * idempotent: they run on EVERY command, so this is for `nvm use 20` / `export PATH=...`, never `npm install`.
   */
  before_script: z.array(z.string()).optional(),
})

const DEFAULTS = {
  listenHost: "0.0.0.0",
  listenPort: 8787,
  idleTtlMin: 30,
  maxEnvs: 4,
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export async function loadConfig(configPath: string): Promise<RunnerConfig> {
  const abs = resolve(configPath)

  let text: string
  try {
    text = await readFile(abs, "utf8")
  } catch (err) {
    const hint =
      (err as NodeJS.ErrnoException).code === "ENOENT"
        ? ` (set CONFIG_FILE to the config path, or place ${DEFAULT_CONFIG_FILE} in the working directory)`
        : ""
    throw new Error(`runner config: cannot read ${abs}: ${(err as Error).message}${hint}`)
  }

  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch (err) {
    throw new Error(`runner config: ${abs} is not valid YAML: ${(err as Error).message}`)
  }

  // Named before the schema runs, so the message can say what to write instead of "Invalid input".
  if (isRecord(raw) && typeof raw.ssl_enable === "boolean") {
    throw new Error(
      `runner config: ${abs} ("ssl_enable"): use 1 or 0, not true/false (1 = TLS on, 0 = plain HTTP)`
    )
  }

  const parsed = RunnerConfigSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const at = issue?.path?.length ? ` ("${issue.path.join(".")}")` : ""
    throw new Error(`runner config: ${abs}${at}: ${issue?.message ?? "schema mismatch"}`)
  }
  const doc = parsed.data

  const base = dirname(abs)
  const anchor = (value: string) => (isAbsolute(value) ? value : resolve(base, value))

  const sslEnabled = (doc.ssl_enable ?? 1) === 1
  let sslCrtPath: string | null = null
  let sslKeyPath: string | null = null
  if (sslEnabled) {
    if (!doc.ssl_crt) {
      throw new Error(`runner config: ${abs} ("ssl_crt"): required when ssl_enable is 1 (or set ssl_enable: 0)`)
    }
    if (!doc.ssl_key) {
      throw new Error(`runner config: ${abs} ("ssl_key"): required when ssl_enable is 1 (or set ssl_enable: 0)`)
    }
    sslCrtPath = anchor(doc.ssl_crt)
    sslKeyPath = anchor(doc.ssl_key)
  }

  // Blank lines are not shell statements; keeping them would add noise to every command's output for nothing.
  const beforeScript = (doc.before_script ?? []).map((line) => line.trim()).filter(Boolean)
  const idleTtlMin = doc.idle_ttl_min ?? DEFAULTS.idleTtlMin

  return {
    listenHost: doc.listen_host ?? DEFAULTS.listenHost,
    listenPort: doc.listen_port ?? DEFAULTS.listenPort,
    sslEnabled,
    sslCrtPath,
    sslKeyPath,
    token: doc.token,
    workspaceRoot: anchor(doc.workspace_root ?? "workspaces"),
    idleTtlMs: idleTtlMin * 60_000,
    maxEnvs: doc.max_envs ?? DEFAULTS.maxEnvs,
    beforeScript,
  }
}