/**
 * Environment lifecycle (rule 40).
 *
 * One `Env` = one workspace directory + one process group owner. The hard semantics this file implements, all of
 * which are part of the protocol contract:
 *
 * 1. **Closing the connection kills the command** - `exec` takes an abort callback from the HTTP layer; abort →
 *    `process.kill(-pid)` on the whole group.
 * 2. **Timeouts kill the whole process group**, not just the shell. `npm run build` forks; killing only the parent
 *    leaves orphans burning CPU, which would mean `release` did not actually release anything.
 * 3. **Escapes are NOT guaranteed cleaned**: a command that uses `setsid`/`nohup`/double-fork leaves the group and
 *    survives. That is stated in the README and must not be "fixed" with process-tree scanning (fragile, and it
 *    would just raise the bar slightly while suggesting a guarantee we do not make).
 * 4. **One exec at a time per env**, queued. Serial keeps "kill the current command" unambiguous - with parallel
 *    commands, aborting one would either kill its siblings or need per-command groups for no product benefit.
 * 5. **TTL reclamation is the runner's call**, default 30 minutes idle. The app heartbeats while a confirmation is
 *    pending, so an env the human is deciding on is not reaped underneath them.
 *
 * No isolation, no resource limits: a bare non-root process (no docker, no chroot, no cgroups). A command can read
 * this server's token and leaf key, bind ports or fork-bomb the host. See rule 40.
 */
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { RunnerError } from "./errors.js"
import { LogTail } from "./logtail.js"
import { LIMITS, type ExecEvent } from "./protocol.js"

export interface TemplateSpec {
  /** Shell script run once when the env is created; non-zero exit = creation fails with `prescript_failed` */
  prescript?: string
  /** Environment variables for the prescript and every exec (PATH inherits) */
  env?: Record<string, string>
}

export interface EnvManagerOptions {
  workspaceRoot: string
  templates: Record<string, TemplateSpec>
  idleTtlMs: number
  maxEnvs: number
}

/**
 * POSIX single-quote escaping, so a prescript path containing spaces or quotes survives `sh -c`.
 * `a'b` -> `'a'\''b'`
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

interface Env {
  id: string
  template: string
  dir: string
  createdAt: number
  lastUsedAt: number
  /** Serializes exec calls on this env */
  chain: Promise<unknown>
  /** Currently running command, so release/abort can kill it */
  current: { pid: number; kill: (reason: "abort" | "timeout") => void } | null
}

export interface ExecOutcome {
  exitCode: number
  timedOut: boolean
  cancelled: boolean
  /** Tail of stdout+stderr, used for timeout/cancel error messages */
  tail: string
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // Negative pid = the whole process group (spawn used detached:true, so the child leads its own group).
    process.kill(-pid, signal)
  } catch {
    // Already gone, or the group never formed - either way there is nothing left to kill.
  }
}

export class EnvManager {
  private readonly envs = new Map<string, Env>()
  private sweeper: NodeJS.Timeout | null = null
  private startedAt = Date.now()

  constructor(private readonly opts: EnvManagerOptions) {}

  get uptimeSec(): number {
    return Math.floor((Date.now() - this.startedAt) / 1000)
  }

  get templates(): string[] {
    return Object.keys(this.opts.templates).sort((a, b) => a.localeCompare(b))
  }

  start(): void {
    if (this.sweeper) return
    const tick = Math.max(5000, Math.min(60000, Math.floor(this.opts.idleTtlMs / 4)))
    this.sweeper = setInterval(() => {
      void this.reapIdle()
    }, tick)
    this.sweeper.unref?.()
  }

  async shutdown(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper)
    this.sweeper = null
    for (const env of [...this.envs.values()]) await this.destroy(env)
  }

  /** Idle sweep: never reaps an env with a command in flight. */
  private async reapIdle(): Promise<void> {
    const now = Date.now()
    for (const env of [...this.envs.values()]) {
      if (env.current) continue
      if (now - env.lastUsedAt < this.opts.idleTtlMs) continue
      await this.destroy(env)
    }
  }

  create = async (templateName: string): Promise<{ id: string; prescriptMs: number }> => {
    const template = this.opts.templates[templateName]
    if (!template) {
      throw new RunnerError(
        "template_missing",
        `Unknown template "${templateName}". Available: ${this.templates.join(", ") || "(none)"}`
      )
    }
    await this.evictIfFull()

    const id = randomUUID().replace(/-/g, "")
    const dir = join(this.opts.workspaceRoot, id)
    await mkdir(dir, { recursive: true })

    const env: Env = {
      id,
      template: templateName,
      dir,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      chain: Promise.resolve(),
      current: null,
    }
    this.envs.set(id, env)

    const startedAt = Date.now()
    if (template.prescript) {
      // Run it THROUGH sh rather than executing the file directly: the prescript does not have to be chmod +x, which
      // is one less thing to get wrong when copying a template folder onto a fresh host.
      const command = `sh ${shellQuote(template.prescript)}`
      const result = await this.runCommand(env, command, LIMITS.prescriptTimeoutMs, () => {}, template.env)
      if (result.exitCode !== 0) {
        await this.destroy(env)
        const detail = result.timedOut ? "timed out" : `exited with code ${result.exitCode}`
        throw new RunnerError(
          "prescript_failed",
          `The template prescript ${detail}.${result.tail ? `\n${result.tail}` : ""}`
        )
      }
    }
    return { id, prescriptMs: Date.now() - startedAt }
  }

  /** Most-recently-used eviction when at capacity; refuses if every env is busy. */
  private async evictIfFull(): Promise<void> {
    if (this.envs.size < this.opts.maxEnvs) return
    const idle = [...this.envs.values()]
      .filter((env) => !env.current)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    const victim = idle[0]
    if (!victim) {
      throw new RunnerError(
        "runner_busy",
        `The runner is at its ${this.opts.maxEnvs}-environment limit and every environment is running a command`
      )
    }
    await this.destroy(victim)
  }

  require(envId: string): Env {
    const env = this.envs.get(envId)
    if (!env) throw new RunnerError("env_gone", "The environment no longer exists (it was released or expired)")
    return env
  }

  envDir(envId: string): string {
    return this.require(envId).dir
  }

  touch(envId: string): void {
    const env = this.envs.get(envId)
    if (env) env.lastUsedAt = Date.now()
  }

  /** Queued exec: the promise settles when the command exits, times out or is aborted. */
  exec = (
    envId: string,
    cmd: string,
    timeoutMs: number,
    onEvent: (event: ExecEvent) => void,
    isAborted: () => boolean
  ): Promise<ExecOutcome> => {
    const env = this.require(envId)
    const clamped = Math.min(Math.max(timeoutMs, LIMITS.execMinMs), LIMITS.execMaxMs)
    const run = env.chain.then(async () => {
      if (isAborted()) {
        return { exitCode: 499, timedOut: false, cancelled: true, tail: "" } satisfies ExecOutcome
      }
      return this.runCommand(env, cmd, clamped, onEvent, undefined, isAborted)
    })
    // Keep the chain alive even when this command fails, otherwise one rejection would block all later execs.
    env.chain = run.catch(() => undefined)
    return run
  }

  /**
   * Spawn one command in the env directory. Emits base64 stdout/stderr so binary-ish output survives the wire;
   * the app decides what reaches the model.
   */
  private runCommand(
    env: Env,
    cmd: string,
    timeoutMs: number,
    onEvent: (event: ExecEvent) => void,
    extraEnv?: Record<string, string>,
    isAborted?: () => boolean
  ): Promise<ExecOutcome> {
    return new Promise<ExecOutcome>((resolve) => {
      const tail = new LogTail()
      let settled = false
      let timedOut = false
      let cancelled = false

      const child = spawn("/bin/sh", ["-c", cmd], {
        cwd: env.dir,
        env: { ...process.env, ...(extraEnv ?? {}) },
        // detached: the child leads its own process group, which is what makes kill(-pid) reach its descendants.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      })

      const finish = (exitCode: number) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearInterval(abortPoll)
        env.current = null
        env.lastUsedAt = Date.now()
        resolve({ exitCode, timedOut, cancelled, tail: tail.toString() })
      }

      const timer = setTimeout(() => {
        timedOut = true
        if (child.pid) killGroup(child.pid, "SIGKILL")
      }, timeoutMs)

      // The HTTP layer tells us about a dropped connection through this closure; there is no event to subscribe to.
      const abortPoll = setInterval(() => {
        if (settled || !isAborted?.()) return
        cancelled = true
        if (child.pid) killGroup(child.pid, "SIGKILL")
      }, 250)

      if (child.pid) {
        env.current = {
          pid: child.pid,
          kill: (reason) => {
            if (reason === "timeout") timedOut = true
            else cancelled = true
            killGroup(child.pid as number, "SIGKILL")
          },
        }
      }

      const pump = (chunk: Buffer, stream: "stdout" | "stderr") => {
        const text = chunk.toString("utf8")
        tail.push(text)
        onEvent({ t: stream, b64: chunk.toString("base64") })
      }

      child.stdout?.on("data", (chunk: Buffer) => pump(chunk, "stdout"))
      child.stderr?.on("data", (chunk: Buffer) => pump(chunk, "stderr"))

      child.on("error", (err) => {
        tail.push(`spawn failed: ${err.message}`)
        onEvent({ t: "stderr", b64: Buffer.from(`spawn failed: ${err.message}\n`, "utf8").toString("base64") })
        finish(127)
      })

      child.on("close", (code, signal) => {
        if (cancelled) {
          // The app maps user_cancelled from its own abort bookkeeping; the runner just reports the ceasing code.
          finish(130)
          return
        }
        if (timedOut) {
          finish(124)
          return
        }
        finish(typeof code === "number" ? code : signal ? 137 : 0)
      })
    })
  }

  release = async (envId: string): Promise<void> => {
    const env = this.envs.get(envId)
    // Idempotent by contract: releasing an env that expired already is not an error.
    if (!env) return
    await this.destroy(env)
  }

  private async destroy(env: Env): Promise<void> {
    this.envs.delete(env.id)
    if (env.current) {
      // Kill the running command's group before removing the directory, or a surviving shell keeps writing into it.
      killGroup(env.current.pid, "SIGKILL")
      env.current = null
    }
    await rm(env.dir, { recursive: true, force: true }).catch(() => undefined)
  }
}