/**
 * App singleton and bootstrap: app-level singleton; lazyInit triggers bootstrap only on first use.
 */
import { AppState } from "react-native"
import { lazyInit } from "../core/lazy"
import { ensureBootstrap } from "../core/projects"
import { kProviderRegistry } from "../core/providers"
import { kSecretStore } from "../core/secrets"
import { kGitApp } from "../core/git"
import { kSystemPromptStore } from "../core/system-prompts"
import { kSkillStore } from "../core/skills"
import { kAgentModeStore } from "../core/agent-modes"
import { kRunnerRegistry } from "../core/runners"
import { kRunnerCaStore } from "../core/runner-ca"
import { hydrateAppSettings } from "../state/settings"
import { initLastProjectMemory } from "../state/runtime"
import { flushLastProject } from "../core/last-project"
import { sweepShareCache } from "../core/import-export"
import { runProjectSweepIfDue } from "../core/project-sweeper"
import { flushAllSessions } from "../state/chat"
import { noteRunnerHook } from "../state/runnerflow"

class App {
  ready: Promise<void>

  constructor() {
    // Fallback inside bootstrap: ready never rejects, so kApp().ready.then(...) cannot bubble up as Uncaught (in promise)
    this.ready = this.bootstrap().catch((err) => {
      console.warn("bootstrap failed", err)
    })
    // Force flush on backgrounding: backstop for the 800ms message debounce + draft/read-state persistence (turns themselves are not interrupted by backgrounding, R1-Q4)
    AppState.addEventListener("change", (state) => {
      if (state !== "active") {
        void flushAllSessions()
        // same backstop for the last-working-project memory (3s/5s debounced write)
        void flushLastProject()
      } else {
        // App resume: drop runner env records whose reported expiry has passed (debounced prune).
        noteRunnerHook()
      }
    })
  }

  private async bootstrap(): Promise<void> {
    await Promise.all([
      ensureBootstrap(),
      kProviderRegistry().load(),
      kSecretStore().load(),
      kGitApp().load(),
      kSystemPromptStore().load(),
      kSkillStore().load(),
      kAgentModeStore().load(),
      // Remote runner (rule 40): registry (runners.json) + the CA/leaf public records (runner-ca.json).
      // Both are plain metadata; their secret halves live in EncryptedStorage and are read per call.
      kRunnerRegistry().load(),
      kRunnerCaStore().load(),
      // App-level preferences (rule 31 persistence): theme / reasoning mode / font scale / auto-approve hydrate
      // from app-settings.json before the first frame paints theme-dependent UI.
      hydrateAppSettings(),
      // Restore the last-working project (memory only - never an export item) + start recording switches
      initLastProjectMemory(),
    ])
    // Periodic stale-cache cleanup (24h TTL): fire-and-forget, export/open staging is never blocking startup.
    sweepShareCache().catch(() => {})
    // Orphan project-state sweeper (14-day window, startup async): never blocks startup.
    runProjectSweepIfDue().catch(() => {})
  }
}

export const kApp = lazyInit<App>(() => new App())
