/**
 * cafebeeai-runner entry point.
 *
 * Usage:
 *   CONFIG_FILE=/path/to/runner.config.yaml cafebeeai-runner
 *   CAFEBEEAI_RUNNER_CONFIG=/path/to/runner.config.yaml cafebeeai-runner
 *
 * The config file is located through the environment only - there are no flags. A file path on the command line is
 * world-readable in `/proc`, and the token plus the TLS paths are exactly the kind of value that should not show up
 * there. `CONFIG_FILE` is the documented name; `CAFEBEEAI_RUNNER_CONFIG` remains as an alias.
 *
 * Startup order matters: the config and (when TLS is on) the leaf pair are validated BEFORE the port is bound, so a
 * misconfigured host fails with a readable message instead of a half-listening server.
 *
 * This process is a bare non-root Node server: no container, no chroot, no resource limits. Commands run with the
 * same privileges as this process and can read its config (including the bearer token and the leaf key). That is
 * the accepted design of a "temporary workbench on a machine you own" - see the README.
 */
import { version } from "../package.json"
import { loadConfig, configPathFromEnv } from "./config.js"
import { startServer } from "./server.js"

async function main(): Promise<void> {
  const configPath = configPathFromEnv()
  if (!configPath) {
    console.error(
      "cafebeeai-runner: a config file is required.\n" +
        "  CONFIG_FILE=./runner.config.yaml cafebeeai-runner\n" +
        "  (CAFEBEEAI_RUNNER_CONFIG is accepted as an alias)"
    )
    process.exitCode = 2
    return
  }

  const config = await loadConfig(configPath)
  const running = await startServer(config)
  const scheme = config.sslEnabled ? "https" : "http"
  console.log(
    `cafebeeai-runner ${version} listening on ${scheme}://${config.listenHost}:${config.listenPort}\n` +
      `  tls: ${config.sslEnabled ? "on" : "OFF (token and uploads are sent in the clear)"}\n` +
      `  before_script: ${config.beforeScript.length ? `${config.beforeScript.length} line(s)` : "(none)"}\n` +
      `  workspaces: ${config.workspaceRoot}\n` +
      `  idle TTL: ${Math.round(config.idleTtlMs / 60000)} min, max environments: ${config.maxEnvs}`
  )
  if (!config.sslEnabled) {
    console.warn("cafebeeai-runner: TLS is disabled - only use this on a network you trust.")
  }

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