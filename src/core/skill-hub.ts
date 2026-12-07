/**
 * App-built-in Skill Hub (rule 36): a hardcoded, read-only catalog of skill templates that ship with the APK
 * WITHOUT being forced into the user's Skills list. The user browses the catalog and "Adds" the ones they want,
 * naming each copy freely.
 *
 * Add = COPY SNAPSHOT: `kSkillStore().create(name, content)` produces a normal SkillEntry (editable / deletable /
 * rides the `v1/skill` transfer) with no link back to the hub - no `sourceId`, no "already added" check (repeat
 * adds are allowed; case-insensitive name uniqueness is the only constraint), and hub updates never rewrite
 * added copies. New template = one more entry in the frozen array below. All copy is en-US (rule 14).
 */
export interface SkillHubEntry {
  /** Stable literal key for the hub entry (never written to skills.json - created skills get their own uuid). */
  id: string
  /** Default slash-token name pre-filled into the Add dialog; the user may rename freely at add time. */
  suggestedName: string
  /** One-line catalog description (why you would want to add this). */
  description: string
  /** The skill body copied verbatim into the created skill (trailing whitespace normalized). */
  content: string
}

export const SKILL_HUB: readonly SkillHubEntry[] = Object.freeze([
  Object.freeze({
    id: "hub-runner-tools",
    suggestedName: "use-runner",
    description: "Remote tool workflow: build on your own machine, bring artifacts back.",
    content: `Remote runner tools are available for work that must run outside this device
(building native code, running toolchains, heavy computation). The runner is a temporary sandbox on a machine the user owns. Only use it when the user asks for remote work or the task is impossible on-device.

Workflow:
1. Call list_runners to discover the runners available right now (it lists only reachable runners; a no-active-runner error means the runner machine is offline or the network is down). If nothing is configured, tell the user to set up a runner in Settings -> Remote Runner; if runners are configured but unreachable, tell the user to bring the machine online and retry. Do not attempt anything else.
2. runner_upload pushes a Project file or directory into the runner's scratch workspace (zip transfer). The workspace starts EMPTY - upload every source the job needs. Re-uploading the same path overwrites those files and never deletes files you did not list (use runner_exec rm for cleanup).
3. runner_exec runs a shell command in the workspace and streams output back (the tail shown to you is capped at the last 32 KB of combined output). Run one command at a time per environment; set timeout_s generously for builds (10-1800 s, default 300 s).
4. runner_download brings files back into the Project. Always return the artifacts the user asked for (APKs, bundles, logs, reports) into a sensible project_dir - nothing on the runner survives indefinitely.

Notes:
- Pass runner_id on every runner_* call (it is required); get the ids from list_runners.
- Upload and download need the user's approval (confirmation cards); exec does not. If an approval is rejected, stop and ask.
- If an environment disappears (env_gone), the tool self-heals by recreating it and re-uploading the last manifest - retry the command once after that.
- The runner host may be offline; a failed connection is not a reason to abandon the task silently - report it and offer alternatives.`,
  }),
])
