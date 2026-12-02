/**
 * cafebeeai-runner entry point.
 *
 * Usage:
 *   cafebeeai-runner --config /path/to/runner.config.json
 *   CAFEBEEAI_RUNNER_CONFIG=/path/to/runner.config.json cafebeeai-runner
 *
 * Startup order matters: the config and the leaf pair are validated BEFORE the port is bound, so a misconfigured
 * host fails with a readable message instead of a half-listening server.
 *
 * This process is a bare non-root Node server: no container, no chroot, no resource limits. Commands run with the
 * same privileges as this process and can read its config (including the bearer token and the leaf key). That is
 * the accepted design of a "temporary workbench on a machine you own" - see the README.
 */
import { loadConfig } from "./config.js"
import { startServer } from "./server.js"

function configPathFromArgv(argv: string[]): string | null {
  const idx = argv.findIndex((arg) => arg === "--config" || arg === "-c")
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1] as string
  const inline = argv.find((arg) => arg.startsWith("--config="))
  if (inline) return inline.slice("--config=".length)
  return process.env.CAFEBEEAI_RUNNER_CONFIG ?? null
}

async function main(): Promise<void> {
  const configPath = configPathFromArgv(process.argv.slice(2))
  if (!configPath) {
    console.error(
      "cafebeeai-runner: a config file is required.\n" +
        "  cafebeeai-runner --config ./runner.config.json\n" +
        "  (or set CAFEBEEAI_RUNNER_CONFIG)"
    )
    process.exitCode = 2
    return
  }

  const config = await loadConfig(configPath)
  const running = await startServer(config)
  const templates = Object.keys(config.templates)
  console.log(
    `cafebeeai-runner listening on https://${config.host}:${config.port}\n` +
      `  templates: ${templates.length ? templates.join(", ") : "(none - /v1/envs will fail with template_missing)"}\n` +
      `  workspaces: ${config.workspaceRoot}\n` +
      `  idle TTL: ${Math.round(config.idleTtlMs / 60000)} min, max environments: ${config.maxEnvs}`
  )

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`cafebeeai-runner: ${signal} received, releasing environments...`)
    try {
      await running.close()
    } finally {
      process.exit(0)
    }
  }
  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
}

main().catch((err) => {
  console.error(`cafebeeai-runner: ${(err as Error)?.message ?? String(err)}`)
  process.exitCode = 1
})