/**
 * The tool list: read_file / list_files / search_files / git_diff / write_file / edit_file / delete_file /
 * download_file / zip_directory / run_javascript, plus the remote runner quartet list_runners / runner_upload /
 * runner_exec / runner_download (rule 40 - always present; `list_runners` answers its own no-active-runner line).
 * Hand-written JSON Schema (replacing the AI SDK's tool()/zodSchema()) + executors;
 * scope locked to the Project directory, the git repository internals (`.git`) are off-limits (all other hidden files/dirs are allowed;
 * app state lives outside the Project in project-meta/, so nothing else needs reserving);
 * Every tool call is gated by the conversation's agent mode (core/agent-modes.ts): switch ON = runs immediately,
 * switch OFF = pauses on a per-card confirmation (toolflow); reads above 64KB are truncated; read/edit/search gate on CONTENT (a NUL probe on the
 * already-decoded text, see core/file-sniff.ts) rather than an extension whitelist, with pre-read
 * size caps (8 MB read / 512 KB edit) bounding the cost of deciding;
 * download_file fetches only AFTER approval: a plain http/https GET streamed straight to cache staging by react-native-blob-util
 * (no JS memory), redirects followed under the library's own cap, 2xx required, 50MB hard limit, 300s no-data stall watchdog
 * (the watchdog bites only the request - the human wait before it stays unbounded).
 * File sources use Project-relative paths.
 * run_javascript evaluates model code as an async function body in a hidden one-shot sandboxed WebView (browser DOM env, NOT Node.js;
 * network sealed, no native dialogs) - 32757B code cap, 10s wall clock from slot acquisition, 64KB result cap; execution rides the evalflow
 * FIFO queue (max 3 mounted WebViews) + the hidden host in GlobalHosts, and its confirmation goes through toolflow like the write tools.
 * The execution context ToolExecContext carries (projectId, convId, toolCallId, signal): confirmation bridges register by conversation ownership,
 * so cancellations/badges never cross-talk between parallel WIP conversations; signal lets network-holding tools (download) end their native task on stop/preempt.
 * Tool names/descriptions/parameter docs and result fields returned to the model are always en-US (model-facing); UI copy such as confirmation cards was zh-CN and is now en-US everywhere.
 */
import ReactNativeBlobUtil from "react-native-blob-util"
import type { ToolCallKind } from "../core/chats"
import { joinPath, readText, listDir, writeText, writeU8, exists, isDirectory, statOf, moveInto, unlink, unlinkRecursive } from "../core/fs"
import { projectRoot, getProject } from "../core/projects"
import { projectGitStatus, type GitStatus } from "../core/git"
import { changedEntries } from "../core/git-status"
import { normalizeRelativePath, normalizeProjectPath, isLikelyBinaryExtension, matchGlob, sanitizeFilename, RESERVED_SEGMENTS } from "../core/paths"
import { detectContentKind, contentRejectionMessage } from "../core/file-sniff"
import { stageDownloadTmp } from "../core/import-export"
import { collectSelection, packSelectionToZip, resolveZipRelPath } from "../core/zip-pack"
import {
  requestWriteConfirmation,
  requestDeleteConfirmation,
  requestDownloadConfirmation,
  requestZipConfirmation,
  requestEvalConfirmation,
  requestRunnerUploadConfirmation,
  requestRunnerDownloadConfirmation,
  requestApproval,
  setDownloadProgress,
  clearDownloadProgress,
  USER_REJECTED_ERROR,
  type GenericGateTool,
} from "../state/toolflow"
import { requestEval } from "../state/evalflow"
import { EVAL_LIMITS } from "./eval-doc"
import { formatBytes, utf8ByteLength } from "../core/format"
import { kRunnerRegistry } from "../core/runners"
import { dropRunnerStaging, probeRunnerHealth, stageRunnerDir } from "../core/runner-client"
import { commitDownload, planDownload } from "../core/runner-extract"
import { RUNNER_LIMITS, tailOutput } from "../core/runner-protocol"
import {
  NO_ACTIVE_RUNNER_ERROR,
  liveBinding,
  prepareUpload,
  resolveRunner,
  runDownload,
  runExec,
  runUpload,
} from "../state/runnerflow"

export const MAX_READ_BYTES = 64 * 1024
/** Pre-read caps: the content gate runs AFTER decoding, so the ceiling bounds how much a doomed read can cost. */
export const MAX_READ_FILE_BYTES = 8 * 1024 * 1024
/** edit_file reads the WHOLE file and rewrites it; keep it aligned with the Files page's 512 KB edit cap. */
export const MAX_EDIT_FILE_BYTES = 512 * 1024
const MAX_WALK_DEPTH = 4
const MAX_LIST_ENTRIES = 500
const MAX_SEARCH_FILES = 500
const MAX_SEARCH_MATCHES = 50
const MAX_SEARCH_FILE_BYTES = 256 * 1024
const MAX_SEARCH_TOTAL_CHARS = 8 * 1024 * 1024
/** git_diff lists at most this many changed paths (same "one action's worth" budget as MAX_LIST_ENTRIES) */
const MAX_GIT_DIFF_ENTRIES = 500

/** download_file hard caps: streamed body size (Content-Length is only a pre-check, the stream counter is authoritative) and stall timeout (ms with zero bytes received) */
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024
export const DOWNLOAD_STALL_MS = 300 * 1000
const DOWNLOAD_CANCELLED_ERROR = "user_cancelled: The user has interrupted this operation."

/** Convert a relative path to an absolute path inside the project; throw on illegal/reserved paths (anti-escape) */
export function resolveToolPath(projectId: string, relPath: string): string {
  const normalized = normalizeRelativePath(relPath)
  if (!normalized || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Invalid path: ${relPath}`)
  }
  if (normalized.split("/").some((seg) => RESERVED_SEGMENTS.has(seg))) {
    throw new Error(`Path is reserved and cannot be accessed by tools: ${relPath}`)
  }
  return joinPath(projectRoot(projectId), normalized)
}

/**
 * Root-tolerant sibling of `resolveToolPath` (core/paths `normalizeProjectPath`): `""` / `.` resolve to the
 * project root, `..` is clamped, a RESERVED segment throws. Use it ONLY for tools that immediately check
 * existence / directory-ness afterwards (read_file / edit_file / list_files / search_files): a root-tolerant
 * path in write_file or delete_file would target the Project root itself.
 */
export function resolveDirPath(projectId: string, relPath: string): string {
  const normalized = normalizeProjectPath(relPath)
  if (normalized === null) {
    throw new Error(`Path is reserved and cannot be accessed by tools: ${relPath}`)
  }
  return normalized ? joinPath(projectRoot(projectId), normalized) : projectRoot(projectId)
}

/**
 * Shared pre-read cap check. Throws nothing: callers turn a non-null result into their own tool error.
 * The content gate can only run on decoded text, so this is the only thing standing between an
 * arbitrary 200 MB file and `readText` (a truncating read would have to load everything first).
 */
async function oversizeRejection(abs: string, cap: number, verb: "read" | "edit"): Promise<Record<string, unknown> | null> {
  const st = await statOf(abs)
  const size = Number(st?.size ?? 0)
  if (!Number.isFinite(size) || size <= cap) return null
  return { ok: false, error: `File too large to ${verb} (over ${formatBytes(cap)}): check it with list_files or search_files instead` }
}

export interface ToolExecContext {
  toolCallId: string
  projectId: string
  convId: string
  /** Effective agent-mode id of this conversation (core/agent-modes.ts) - every approval gate resolves against it */
  agentModeId: string
  /** Current turn's abort signal (stop/preempt): request-holding tools (download_file) end their native task through it */
  signal?: AbortSignal
}

/**
 * Generic approval gate for the tools with no rich frozen-snapshot hub (read_file / list_files / search_files /
 * list_runners / runner_exec): agent-mode ON passes through, OFF pauses on the generic [Reject][Approve] card.
 * Reads are non-destructive, so Approve runs the call with its original arguments (nothing is frozen).
 */
async function gateGeneric(
  tool: GenericGateTool,
  ctx: ToolExecContext
): Promise<{ ok: true } | { ok: false; rejected: true; error: string }> {
  const approved = await requestApproval(
    { tool, toolCallId: ctx.toolCallId, projectId: ctx.projectId, convId: ctx.convId },
    ctx.agentModeId
  )
  return approved ? { ok: true } : { ok: false, rejected: true, error: USER_REJECTED_ERROR }
}

export interface ToolDef {
  name: ToolCallKind
  description: string
  /** JSON Schema for OpenAI function.parameters */
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>, ctx: ToolExecContext) => Promise<Record<string, unknown>>
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function asInt(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  return Number.isFinite(n) ? Math.trunc(n) : undefined
}

/** `paths` argument: a string array with blank entries dropped; undefined when absent/empty (= whole base). */
function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
  return items.length > 0 ? items : undefined
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    count++
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return count
}

interface WalkState {
  out: string[]
  truncated: boolean
}

export function buildTools(projectId: string): ToolDef[] {
  const root = projectRoot(projectId)

  /** Recursively collect relative paths (skipping the reserved `.git` segment; truncated past the cap); with includeDirs=true, directories are also emitted with a trailing `/` */
  const walkTree = async (
    dir: string,
    prefix: string,
    depth: number,
    state: WalkState,
    cap: number,
    includeDirs: boolean
  ): Promise<void> => {
    if (depth <= 0 || state.truncated) return
    let names: string[]
    try {
      names = await listDir(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (RESERVED_SEGMENTS.has(name)) continue
      const full = joinPath(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      let isDir = false
      try {
        isDir = await isDirectory(full)
      } catch {
        continue
      }
      if (isDir) {
        if (includeDirs) {
          if (state.out.length >= cap) {
            state.truncated = true
            return
          }
          state.out.push(`${rel}/`)
        }
        await walkTree(full, rel, depth - 1, state, cap, includeDirs)
      } else {
        if (state.out.length >= cap) {
          state.truncated = true
          return
        }
        state.out.push(rel)
      }
    }
  }

  const tools: ToolDef[] = [
    {
      name: "read_file",
      description:
        "Read the text content of a file inside the Project workspace. Every line is prefixed with its line number (use start_line/end_line to read a range). Files larger than 64KB are truncated; files over 8 MB are refused. Content decides whether a file is text (a NUL probe), so a binary file is refused regardless of its name. Use it to gather context before answering or to quote file content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the Project root" },
          start_line: { type: "integer", description: "1-based first line to read (inclusive). Omit to read from the beginning." },
          end_line: { type: "integer", description: "1-based last line to read (inclusive). Omit to read to the end. Values past the end of the file are clamped." },
        },
        required: ["path"],
      },
      execute: async (args, ctx) => {
        const gate = await gateGeneric("read_file", ctx)
        if (!gate.ok) return gate
        const path = asString(args.path)
        if (!path) return { ok: false, error: "Missing required argument: path" }
        const abs = resolveDirPath(projectId, path)
        if (!(await exists(abs))) return { ok: false, error: `File not found: ${path}` }
        if (await isDirectory(abs)) return { ok: false, error: `Path is a directory, not a file: ${path}` }
        const tooLarge = await oversizeRejection(abs, MAX_READ_FILE_BYTES, "read")
        if (tooLarge) return tooLarge
        const text = await readText(abs)
        const kind = detectContentKind(text)
        if (kind !== "text") return { ok: false, error: contentRejectionMessage(kind, path, "read") }
        if (text.length === 0) return { ok: true, content: "" }
        const lines = text.split("\n")
        const startArg = asInt(args.start_line)
        const endArg = asInt(args.end_line)
        if (startArg !== undefined && startArg < 1) return { ok: false, error: `Invalid start_line: ${startArg}` }
        if (endArg !== undefined && endArg < 1) return { ok: false, error: `Invalid end_line: ${endArg}` }
        if (startArg !== undefined && endArg !== undefined && startArg > endArg) {
          return { ok: false, error: `start_line (${startArg}) is greater than end_line (${endArg})` }
        }
        let start = startArg ?? 1
        let end = endArg ?? lines.length
        if (start > lines.length) {
          return { ok: false, error: `start_line (${start}) is beyond the end of the file (${lines.length} lines)` }
        }
        end = Math.min(end, lines.length)
        const selected = lines.slice(start - 1, end).join("\n")
        let body = selected
        let truncated = false
        if (body.length > MAX_READ_BYTES) {
          body = body.slice(0, MAX_READ_BYTES)
          truncated = true
        }
        const content = body
          .split("\n")
          .map((line, i) => `${String(start + i).padStart(4, " ")}\t${line}`)
          .join("\n")
        if (truncated) {
          return {
            ok: true,
            truncated: true,
            note: `File content is larger than ${MAX_READ_BYTES} characters and has been truncated`,
            content,
          }
        }
        return { ok: true, content }
      },
    },

    {
      name: "list_files",
      description:
        "List files and subdirectories (recursively, up to 4 levels) under a directory of the Project workspace. Use it to understand the current workspace layout. Optionally filter entries with a glob pattern.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative directory path to list; omit to list the Project root" },
          pattern: {
            type: "string",
            description:
              'Optional glob filter, e.g. "*.ts" or "src/**/*.json". `*` and `?` match within one path segment; `**` crosses directories. A pattern without "/" matches file names, with "/" matches relative paths.',
          },
        },
      },
      execute: async (args, ctx) => {
        const gate = await gateGeneric("list_files", ctx)
        if (!gate.ok) return gate
        const path = asString(args.path)
        const pattern = asString(args.pattern).trim()
        const target = path ? resolveDirPath(projectId, path) : root
        if (!(await exists(target))) return { ok: false, error: `Path not found: ${path || "/"}` }
        if (!(await isDirectory(target))) return { ok: false, error: `Path is a file, not a directory: ${path || "/"}` }
        const state: WalkState = { out: [], truncated: false }
        await walkTree(target, path || "", MAX_WALK_DEPTH, state, MAX_LIST_ENTRIES, true)
        let files = state.out
        if (pattern) {
          files = files.filter((f) => matchGlob(pattern, f.replace(/\/$/, "")))
        }
        if (state.truncated) {
          return {
            ok: true,
            files,
            truncated: true,
            note: `Listing truncated at ${MAX_LIST_ENTRIES} entries`,
          }
        }
        return { ok: true, files }
      },
    },

    {
      name: "search_files",
      description:
        "Search file contents in the Project workspace with a regular expression (line-based, like grep). Returns at most 50 matches formatted as `path:line: text` with 2 context lines around each match. Escape regex special characters for literal searches. Binary/non-text files are skipped silently.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression to search for (JavaScript RegExp syntax)" },
          path: { type: "string", description: "Relative directory to search; omit to search the whole Project" },
          include: {
            type: "string",
            description: 'Optional glob filter on file names, e.g. "*.ts" (same syntax as list_files pattern)',
          },
          case_insensitive: { type: "boolean", description: "Match case-insensitively (default false)" },
        },
        required: ["pattern"],
      },
      execute: async (args, ctx) => {
        const gate = await gateGeneric("search_files", ctx)
        if (!gate.ok) return gate
        const pattern = asString(args.pattern)
        if (!pattern) return { ok: false, error: "Missing required argument: pattern" }
        let regex: RegExp
        try {
          regex = new RegExp(pattern, args.case_insensitive === true ? "i" : "")
        } catch (err: any) {
          return { ok: false, error: `Invalid regular expression: ${err?.message ?? String(err)}` }
        }
        const path = asString(args.path)
        const include = asString(args.include).trim()
        const target = path ? resolveDirPath(projectId, path) : root
        if (!(await exists(target))) return { ok: false, error: `Path not found: ${path || "/"}` }
        if (!(await isDirectory(target))) return { ok: false, error: `Path is a file, not a directory: ${path || "/"}` }
        const state: WalkState = { out: [], truncated: false }
        await walkTree(target, path || "", MAX_WALK_DEPTH, state, MAX_SEARCH_FILES, false)
        let truncated = state.truncated
        let scannedChars = 0
        const blocks: string[] = []
        let matched = 0
        for (const rel of state.out) {
          if (truncated) break
          if (include && !matchGlob(include, rel)) continue
          // Extension may only say "no need to look" - a text file without a known extension (`Makefile`, scripts) must still be searched.
          if (isLikelyBinaryExtension(rel)) continue
          const abs = resolveToolPath(projectId, rel)
          try {
            const st = await statOf(abs)
            const size = Number(st?.size ?? 0)
            if (Number.isFinite(size) && size > MAX_SEARCH_FILE_BYTES) continue
          } catch {
            continue
          }
          let text: string
          try {
            text = await readText(abs)
          } catch {
            continue
          }
          // Content decides (silently skipped, like before): a PNG renamed to .txt must not be grepped.
          if (detectContentKind(text) !== "text") continue
          if (text.length > MAX_SEARCH_FILE_BYTES) continue
          scannedChars += text.length
          if (scannedChars > MAX_SEARCH_TOTAL_CHARS) {
            truncated = true
            break
          }
          const lines = text.split("\n")
          for (let i = 0; i < lines.length; i++) {
            if (!regex.test(lines[i])) continue
            if (matched >= MAX_SEARCH_MATCHES) {
              truncated = true
              break
            }
            matched++
            const from = Math.max(0, i - 2)
            const to = Math.min(lines.length - 1, i + 2)
            const block: string[] = []
            for (let j = from; j <= to; j++) {
              block.push(`${rel}:${j + 1}: ${lines[j]}`)
            }
            blocks.push(block.join("\n"))
          }
        }
        const matches = blocks.length > 0 ? blocks.join("\n\n") : "No matches"
        if (truncated) {
          return {
            ok: true,
            matches,
            truncated: true,
            note: `Search truncated: at most ${MAX_SEARCH_MATCHES} matches, ${MAX_SEARCH_FILES} files, 256KB per file`,
          }
        }
        return { ok: true, matches }
      },
    },

    {
      name: "git_diff",
      description:
        "Report this Project's working-tree changes as the Files page shows them: VS Code letters `U` untracked, " +
        "`M` modified (staged edits included), `A` added, `D` deleted or missing, `C` unmerged; the worst letter wins. " +
        "Returns `branch`, `hasHead`, `clean`, `changed` (always counted over the whole repository, even when `path` " +
        "narrows the listing) and one `{ path, status, staged }` entry per path, sorted by path. `staged` true means the " +
        "index already holds a change; the file may still carry unstaged edits, so only false proves it is not staged yet. " +
        "An untracked directory is one entry naming the directory, not its contents. Status only: no file contents, " +
        "no changes to the repository, and no repository is ever created.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Project-relative file or directory to narrow the listing; omit or pass `.` for the whole Project. A file path matches exactly; a directory path matches everything under it.",
          },
        },
      },
      execute: async (args, ctx) => {
        const gate = await gateGeneric("git_diff", ctx)
        if (!gate.ok) return gate
        // No RESERVED_SEGMENTS refusal here: `.git` can only ever filter to an empty listing, and every other
        // tool refuses it because `.git` must never be READ. This tool reads no file content at all.
        const norm = normalizeRelativePath(asString(args.path))

        // Two distinct failures, never blurred: no repository at all vs. a repository that cannot be read.
        // The tool never creates one (rule 34: repos appear on the first pull/push/clone only).
        if (!(await exists(joinPath(root, ".git")))) {
          return { ok: false, error: "This project is not a git repository." }
        }
        let status: GitStatus
        try {
          status = await projectGitStatus(projectId)
        } catch (err: any) {
          return { ok: false, error: `Git status failed: ${String(err?.message ?? err)}` }
        }

        const all = changedEntries(status)
        // exact-or-prefix over STATUS DATA, never a filesystem probe: `missing`/`removed` paths do not exist on
        // disk, so stat-ing the path would silently drop their D entries.
        const selected = norm ? all.filter((e) => e.path === norm || e.path.startsWith(`${norm}/`)) : all
        const files = selected.slice(0, MAX_GIT_DIFF_ENTRIES)
        const payload: Record<string, unknown> = {
          ok: true,
          branch: status.branch,
          hasHead: status.hasHead,
          clean: status.clean,
          changed: status.changed,
          files,
        }
        if (selected.length > files.length) {
          payload.truncated = true
          payload.note = `Listing truncated at ${MAX_GIT_DIFF_ENTRIES} entries`
        }
        return payload
      },
    },

    {
      name: "write_file",
      description:
        "Create or overwrite a text file inside the Project workspace. Prefer edit_file for partial edits of existing files. An existing file at the path is overwritten.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the Project root" },
          content: { type: "string", description: "Full content to write into the file" },
        },
        required: ["path", "content"],
      },
      execute: async (args, ctx) => {
        const path = asString(args.path)
        const content = asString(args.content)
        if (!path) return { ok: false, error: "Missing required argument: path" }
        const abs = resolveToolPath(projectId, path)
        const overwrite = await exists(abs)
        const approved = await requestWriteConfirmation(
          {
            tool: "write_file",
            toolCallId: ctx.toolCallId,
            projectId,
            convId: ctx.convId,
            path,
            content,
            overwrite,
          },
          ctx.agentModeId
        )
        if (!approved) {
          return { ok: false, rejected: true, error: USER_REJECTED_ERROR }
        }
        try {
          await writeText(abs, content)
          return { ok: true, overwritten: overwrite }
        } catch (err: any) {
          return { ok: false, error: `Write failed: ${err?.message ?? String(err)}` }
        }
      },
    },

    {
      name: "edit_file",
      description:
        "Edit an existing text file by exact string replacement (old_string -> new_string). old_string must match the file content exactly; if it appears multiple times, either provide more surrounding context to make it unique or set replace_all. Prefer this over write_file for partial edits. Files over 512 KB are refused (use read_file + write_file instead).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the Project root" },
          old_string: { type: "string", description: "Exact non-empty text to replace" },
          new_string: { type: "string", description: "Replacement text (may be empty to delete)" },
          replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring a unique match (default false)" },
        },
        required: ["path", "old_string", "new_string"],
      },
      execute: async (args, ctx) => {
        const path = asString(args.path)
        const oldString = asString(args.old_string)
        const newString = asString(args.new_string)
        if (!path) return { ok: false, error: "Missing required argument: path" }
        if (!oldString) return { ok: false, error: "Missing required argument: old_string (must be non-empty)" }
        if (args.new_string === undefined) return { ok: false, error: "Missing required argument: new_string (pass an empty string to delete)" }
        const abs = resolveDirPath(projectId, path)
        if (!(await exists(abs))) {
          return { ok: false, error: `File not found: ${path}. Use write_file to create a new file.` }
        }
        if (await isDirectory(abs)) return { ok: false, error: `Path is a directory, not a file: ${path}` }
        const tooLarge = await oversizeRejection(abs, MAX_EDIT_FILE_BYTES, "edit")
        if (tooLarge) return tooLarge
        const text = await readText(abs)
        const kind = detectContentKind(text)
        if (kind !== "text") return { ok: false, error: contentRejectionMessage(kind, path, "edit") }
        const count = countOccurrences(text, oldString)
        if (count === 0) return { ok: false, error: `No match found for old_string in: ${path}` }
        const replaceAll = args.replace_all === true
        if (count > 1 && !replaceAll) {
          return {
            ok: false,
            error: `Multiple matches (${count}) found for old_string in: ${path}. Provide more surrounding context to make it unique, or set replace_all.`,
          }
        }
        const approved = await requestWriteConfirmation(
          {
            tool: "edit_file",
            toolCallId: ctx.toolCallId,
            projectId,
            convId: ctx.convId,
            path,
            content: newString,
            oldContent: oldString,
            overwrite: true,
          },
          ctx.agentModeId
        )
        if (!approved) {
          return { ok: false, rejected: true, error: USER_REJECTED_ERROR }
        }
        let next: string
        if (replaceAll) {
          next = text.split(oldString).join(newString)
        } else {
          const idx = text.indexOf(oldString)
          next = text.slice(0, idx) + newString + text.slice(idx + oldString.length)
        }
        try {
          await writeText(abs, next)
          return { ok: true, overwritten: true, replacements: replaceAll ? count : 1 }
        } catch (err: any) {
          return { ok: false, error: `Write failed: ${err?.message ?? String(err)}` }
        }
      },
    },

    {
      name: "delete_file",
      description:
        "Delete a file or directory inside the Project workspace. Directories require recursive=true (it deletes the directory and everything inside it). This cannot be undone.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File or directory path relative to the Project root" },
          recursive: { type: "boolean", description: "Required to delete a directory; deletes the directory and all its contents (default false)" },
        },
        required: ["path"],
      },
      execute: async (args, ctx) => {
        const path = asString(args.path)
        if (!path) return { ok: false, error: "Missing required argument: path" }
        let abs: string
        try {
          abs = resolveToolPath(projectId, path)
        } catch (err: any) {
          return { ok: false, error: String(err?.message ?? err) }
        }
        if (!(await exists(abs))) return { ok: false, error: `File not found: ${path}` }
        const dir = await isDirectory(abs)
        if (dir && args.recursive !== true) {
          return { ok: false, error: `Path is a directory: ${path}. Pass recursive=true to delete it.` }
        }
        const approved = await requestDeleteConfirmation(
          {
            tool: "delete_file",
            toolCallId: ctx.toolCallId,
            projectId,
            convId: ctx.convId,
            path,
            isDirectory: dir,
          },
          ctx.agentModeId
        )
        if (!approved) return { ok: false, rejected: true, error: USER_REJECTED_ERROR }
        try {
          if (dir) await unlinkRecursive(abs)
          else await unlink(abs)
          return { ok: true }
        } catch (err: any) {
          return { ok: false, error: `Delete failed: ${err?.message ?? String(err)}` }
        }
      },
    },

    {
      name: "download_file",
      description:
        "Download a file from an HTTP(S) URL into the Project workspace (e.g. a CDN CSS/JS library needed by a generated web page). The request is a plain GET; an existing file at the path is overwritten. Limits: 2xx response required, redirects followed under the library cap, at most 50MB, 300s no-data timeout.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "HTTP or HTTPS URL of the file to download" },
          path: { type: "string", description: "File path relative to the Project root to store the downloaded file at" },
        },
        required: ["url", "path"],
      },
      execute: async (args, ctx) => {
        const url = asString(args.url)
        const path = asString(args.path)
        if (!url) return { ok: false, error: "Missing required argument: url" }
        if (!path) return { ok: false, error: "Missing required argument: path" }
        if (!/^https?:\/\//i.test(url)) return { ok: false, error: `Invalid URL (only http/https URLs are supported): ${url}` }
        let abs: string
        try {
          abs = resolveToolPath(projectId, path)
        } catch (err: any) {
          return { ok: false, error: String(err?.message ?? err) }
        }
        if (await isDirectory(abs)) return { ok: false, error: `Path is a directory, not a file: ${path}` }
        const overwrite = await exists(abs)
        const approved = await requestDownloadConfirmation(
          {
            tool: "download_file",
            toolCallId: ctx.toolCallId,
            projectId,
            convId: ctx.convId,
            path,
            url,
            overwrite,
          },
          ctx.agentModeId
        )
        if (!approved) return { ok: false, rejected: true, error: USER_REJECTED_ERROR }
        if (ctx.signal?.aborted) return { ok: false, error: DOWNLOAD_CANCELLED_ERROR }

        // The fetch starts only after human approval. The body streams straight into the staging file (native, type 'path' -
        // no bytes pass through JS), blob-util's `timeout` bounds connect/write only (it deliberately leaves file downloads
        // with NO read timeout), so the stall window lives here: any progress tick re-arms it, 300s without bytes cancels
        // the native task. The stream counter is the authoritative size gate (Content-Length can be absent or lie).
        const tmpPath = await stageDownloadTmp()
        let failure: string | null = null
        let aborted = false
        let stalled = false
        let settled = false
        let stallTimer: ReturnType<typeof setTimeout> | null = null
        const task = ReactNativeBlobUtil.config({ path: tmpPath, overwrite: true, followRedirect: true }).fetch("GET", url)
        const armStall = () => {
          if (stallTimer) clearTimeout(stallTimer)
          stallTimer = setTimeout(() => {
            stalled = true
            void task.cancel()
          }, DOWNLOAD_STALL_MS)
        }
        const onAbort = () => {
          aborted = true
          void task.cancel()
        }
        const exceedCap = () => {
          failure = `Download failed: the file exceeds the ${formatBytes(MAX_DOWNLOAD_BYTES)} limit`
          void task.cancel()
        }
        ctx.signal?.addEventListener("abort", onAbort, { once: true })
        armStall()
        task.progress((received, total) => {
          if (settled) return
          armStall()
          setDownloadProgress(ctx.toolCallId, received, Number.isFinite(total) && total > 0 ? total : 0)
          if (received > MAX_DOWNLOAD_BYTES) exceedCap()
        })
        task.stateChange((info) => {
          const declared = Number(info.headers?.["content-length"] ?? info.headers?.["Content-Length"] ?? "")
          if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) exceedCap()
        })
        try {
          const res = await task
          if (aborted) return { ok: false, error: DOWNLOAD_CANCELLED_ERROR }
          if (stalled) return { ok: false, error: `Download failed: timed out (no data received for ${DOWNLOAD_STALL_MS / 1000} seconds)` }
          if (failure) return { ok: false, error: failure }
          if (!res.ok) return { ok: false, error: `Download failed: HTTP ${res.status}` }
          const written = res.path() ?? tmpPath
          const st = await statOf(written)
          const bytes = Number(st?.size ?? 0)
          if (bytes > MAX_DOWNLOAD_BYTES) return { ok: false, error: `Download failed: the file exceeds the ${formatBytes(MAX_DOWNLOAD_BYTES)} limit` }
          await moveInto(written, abs)
          return { ok: true, bytes, overwritten: overwrite }
        } catch (err: any) {
          if (aborted) return { ok: false, error: DOWNLOAD_CANCELLED_ERROR }
          if (stalled) return { ok: false, error: `Download failed: timed out (no data received for ${DOWNLOAD_STALL_MS / 1000} seconds)` }
          if (failure) return { ok: false, error: failure }
          return { ok: false, error: `Download failed: ${err?.message ?? String(err)}` }
        } finally {
          settled = true
          if (stallTimer) clearTimeout(stallTimer)
          ctx.signal?.removeEventListener("abort", onAbort)
          clearDownloadProgress(ctx.toolCallId)
          await unlink(tmpPath).catch(() => 0)
        }
      },
    },

    {
      name: "zip_directory",
      description:
        "Compress files of the Project workspace into a .zip archive inside the Project workspace. `base` is the " +
        "naming root (project-relative): the archive's first level is `base`'s direct contents - `base` itself is " +
        "never a wrapper folder. `paths` optionally selects a subset (project-relative file or directory paths, a " +
        "directory includes its contents recursively); every item must be inside `base`, and passing `base` itself " +
        "is allowed (its contents, no wrapper). Omitting `paths` packs everything under `base`. Entry names are the " +
        "paths relative to `base`, so overlapping items never collide. `output` is the .zip file to write (default: " +
        "`<base name>.zip` next to the base directory). An existing file at the output path is overwritten. " +
        "Limits: 128 MB / 10000 files. Empty directories are not stored and `.git` is excluded.",
      parameters: {
        type: "object",
        properties: {
          base: {
            type: "string",
            description: "Project-relative directory that anchors the archive naming (e.g. `.` or `src`); must exist and be a directory",
          },
          paths: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional subset to include: project-relative file or directory paths inside `base` (a directory includes its contents). Omit to pack everything under `base`.",
          },
          output: {
            type: "string",
            description: "Project-relative .zip path to write (default: `<base name>.zip` next to the base directory)",
          },
        },
        required: ["base"],
      },
      execute: async (args, ctx) => {
        const baseRaw = asString(args.base).trim()
        if (!baseRaw) return { ok: false, error: "Missing required argument: base" }
        const baseNorm = normalizeRelativePath(baseRaw)
        const baseAbs = resolveZipRelPath(root, baseRaw)
        if (!baseAbs) return { ok: false, error: `Path is reserved and cannot be accessed by tools: ${baseRaw}` }
        if (!(await exists(baseAbs))) return { ok: false, error: `Path not found: ${baseRaw}` }
        if (!(await isDirectory(baseAbs))) return { ok: false, error: `Path is a file, not a directory: ${baseRaw}` }
        const paths = asStringArray(args.paths)

        // Output: explicit arg (`.zip` suffix normalized) > `<base>.zip` beside the base > the project display name at the root
        const outRaw = asString(args.output).trim()
        let outRel: string
        if (outRaw) {
          outRel = /\.zip$/i.test(outRaw) ? outRaw : `${outRaw}.zip`
        } else if (baseNorm) {
          outRel = `${baseNorm}.zip`
        } else {
          const proj = await getProject(projectId)
          outRel = `${sanitizeFilename(proj?.displayName || "project") || "project"}.zip`
        }
        const outAbs = resolveZipRelPath(root, outRel)
        if (!outAbs) return { ok: false, error: `Path is reserved and cannot be accessed by tools: ${outRel}` }
        if (await isDirectory(outAbs)) return { ok: false, error: `Output path is a directory: ${outRel}` }
        // An output landing inside the packed tree must never zip its own stale self (skipped wherever the walk meets it)
        const excludeAbs = outAbs.startsWith(`${baseAbs}/`) || outAbs === baseAbs ? outAbs : undefined

        // Request-time count-only plan (statOf, no content read) = the numbers shown in the approval note
        const plan = await collectSelection({ root, base: baseRaw, paths, excludeAbs, read: false, verb: "zip" })
        if (!plan.ok) return { ok: false, error: plan.error }
        if (plan.files.length === 0) return { ok: false, error: `Nothing to zip at ${baseRaw}` }

        const overwrite = await exists(outAbs)
        const approved = await requestZipConfirmation(
          {
            tool: "zip_directory",
            toolCallId: ctx.toolCallId,
            projectId,
            convId: ctx.convId,
            base: baseNorm || ".",
            paths,
            output: outRel,
            overwrite,
            fileCount: plan.files.length,
            totalBytes: plan.totalBytes,
          },
          ctx.agentModeId
        )
        if (!approved) return { ok: false, rejected: true, error: USER_REJECTED_ERROR }

        // Approve runs the walk + pack + write against the frozen base/paths/output (rule 4: the request-time counts may drift, the note says so)
        const packed = await packSelectionToZip({ root, base: baseRaw, paths, excludeAbs, verb: "zip" })
        if (!packed.ok) return { ok: false, error: packed.error }
        const zip = packed.zip ?? new Uint8Array(0)
        try {
          await writeU8(outAbs, zip)
        } catch (err: any) {
          return { ok: false, error: `Write failed: ${err?.message ?? String(err)}` }
        }
        return { ok: true, path: outRel, files: packed.files.length, bytes: zip.length }
      },
    },

    {
      name: "run_javascript",
      description:
        "Evaluate JavaScript code in a sandboxed browser DOM environment and return the result. " +
        "This is a DOM environment (window/document/timers/DOM APIs), NOT Node.js - no require, no process, no fs. " +
        "Network access is blocked (fetch/XHR/WebSocket are unavailable). " +
        "The code runs as an async function body: use `return` to produce the result (top-level `await` is allowed); " +
        "the returned value is serialized to JSON (functions/DOM nodes become descriptive placeholders). " +
        "Hard limits: 32757 bytes of code (UTF-8), 10 second timeout, 64KB result cap (truncated). " +
        "Each call runs in a fresh, isolated environment - state does not persist between calls.",
      parameters: {
        type: "object",
        properties: {
          code: {
            type: "string",
            description:
              "JavaScript source to evaluate. It runs as an async function body (use return to produce the result; top-level await is allowed). Max 32757 bytes (UTF-8).",
          },
        },
        required: ["code"],
      },
      execute: async (args, ctx) => {
        const code = asString(args.code)
        if (!code.trim()) return { ok: false, error: "Missing required argument: code" }
        const sizeBytes = utf8ByteLength(code)
        if (sizeBytes > EVAL_LIMITS.maxCodeBytes) {
          return {
            ok: false,
            error: `code_too_large: code exceeds ${EVAL_LIMITS.maxCodeBytes} bytes (UTF-8); shorten the code and try again`,
          }
        }
        // Approval runs the frozen code snapshot (rule 4): nothing is re-read or re-derived after Approve.
        const approved = await requestEvalConfirmation(
          {
            tool: "run_javascript",
            toolCallId: ctx.toolCallId,
            projectId,
            convId: ctx.convId,
            code,
          },
          ctx.agentModeId
        )
        if (!approved) return { ok: false, rejected: true, error: USER_REJECTED_ERROR }
        return requestEval(ctx.toolCallId, code, ctx.signal)
      },
    },

    /* ---------------------------------------------------------------- remote runner (rule 40) */

    {
      name: "list_runners",
      description:
        "List the remote runners that are reachable right now: id, name, base URL, capability tags, and the health " +
        "endpoint's version/host/tls. Call this before any other runner_* tool - `runner_id` is how you address an " +
        "endpoint. Tags are descriptive only: nothing is routed automatically, the choice is yours. " +
        "Each configured runner is probed in parallel (5s cap per probe) and only runners answering their health " +
        "endpoint are listed; unreachable runners are omitted. When every configured runner is unreachable the " +
        "result is a single explicit no-active-runner error (no name list) - an empty list never means \"nothing configured\".",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        const gate = await gateGeneric("list_runners", ctx)
        if (!gate.ok) return gate
        const items = kRunnerRegistry().list()
        if (!items.length) {
          return { ok: false, error: "No runner is configured. Add one in Settings > Remote Runner > Runner Management." }
        }
        // Health-filtered list (the "list active runners" semantics): the shared probe caps each runner at 5s and
        // cancels the request outright on timeout (no dangling socket).
        const probes = await Promise.all(
          items.map(async (item) => ({ item, health: await probeRunnerHealth(item, ctx.signal) }))
        )
        const active = probes.filter((p) => p.health.ok)
        if (!active.length) {
          // Zero active: never an empty list (the model would misreport "nothing configured"), and never a name
          // list either (rule 40: inactive runners are never candidates) - one shared line that says the machine
          // is unreachable, not "you have no runner".
          return { ok: false, error: NO_ACTIVE_RUNNER_ERROR }
        }
        const runners = active.map(({ item, health }) => {
          const h = health.ok ? health.value : undefined
          return {
            id: item.id,
            name: item.name,
            base_url: item.baseUrl,
            tags: item.tags,
            healthy: true,
            version: h?.version ?? "",
            host: h?.host ?? "",
            tls: h?.tls ?? false,
          }
        })
        return { ok: true, runners }
      },
    },

    {
      name: "runner_upload",
      description:
        "Upload files from the Project into the remote runner's scratch workspace. `base` is the naming root " +
        "(project-relative): files land in `runner_path` with names relative to `base` - `base` itself is never a " +
        "wrapper folder. `paths` optionally selects a subset (project-relative file or directory paths, a directory " +
        "includes its contents recursively); every item must be inside `base`, and passing `base` itself is allowed " +
        "(its contents, no wrapper). Omitting `paths` uploads everything under `base`. " +
        "Re-uploading the same `runner_path` overwrites those files but never deletes files you did not " +
        "list - use runner_exec with `rm` for that. " +
        "The workspace starts EMPTY: nothing is pre-installed, so upload the sources and run whatever setup you need. " +
        "Limits: 20 MB / 2000 files; exceeding a cap is an error naming the actual numbers. " +
        "The workspace is a scratch disk, NOT a mirror of the Project: nothing is uploaded implicitly.",
      parameters: {
        type: "object",
        properties: {
          base: {
            type: "string",
            description: "Project-relative directory that anchors the upload naming (e.g. `.` or `src`); must exist and be a directory",
          },
          paths: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional subset to upload: project-relative file or directory paths inside `base` (a directory includes its contents). Omit to upload everything under `base`.",
          },
          runner_path: { type: "string", description: "Destination directory inside the runner workspace (e.g. `.` or `app`)" },
          runner_id: { type: "string", description: "Registry id from list_runners (required on every call)." },
        },
        required: ["base", "runner_id"],
      },
      execute: async (args, ctx) => {
        const baseRaw = asString(args.base).trim()
        if (!baseRaw) return { ok: false, error: "Missing required argument: base" }
        const paths = asStringArray(args.paths)
        const runnerPath = asString(args.runner_path).trim() || "."
        const runnerId = asString(args.runner_id).trim()

        const resolved = await resolveRunner(runnerId, ctx.signal)
        if (!resolved.ok || !resolved.runner) return { ok: false, error: resolved.error }
        const runner = resolved.runner

        // Pack FIRST: the human approves a concrete file list, and the caps are validated locally.
        const packed = await prepareUpload(projectId, baseRaw, paths)
        if (!packed.ok || !packed.zipPath) return { ok: false, error: packed.error ?? "Could not prepare the upload" }
        const stagingDir = packed.zipPath.slice(0, packed.zipPath.lastIndexOf("/"))

        const approved = await requestRunnerUploadConfirmation(
          {
            tool: "runner_upload",
            toolCallId: ctx.toolCallId,
            projectId,
            convId: ctx.convId,
            runnerName: runner.name,
            runnerPath,
            files: packed.files,
            totalBytes: packed.totalBytes,
          },
          ctx.agentModeId
        )
        if (!approved) {
          await dropRunnerStaging(stagingDir)
          return { ok: false, rejected: true, error: USER_REJECTED_ERROR }
        }
        if (ctx.signal?.aborted) {
          await dropRunnerStaging(stagingDir)
          return { ok: false, error: "user_cancelled: The user has interrupted this operation." }
        }

        const result = await runUpload(
          projectId,
          ctx.convId,
          runner,
          { base: baseRaw, paths },
          runnerPath,
          packed.zipPath,
          packed.files,
          ctx.signal
        )
        // Display-only binding for the runner strip (rule 42): recorded on the tool part, stripped before the model
        // sees the result. Attributed from the conversation's binding at settle time (this call just touched it).
        const ref = liveBinding(projectId, ctx.convId)
        if (!result.ok) {
          return {
            ok: false,
            error: result.error ?? "The upload failed",
            ...(result.cancelled ? { cancelled: true } : {}),
            ...(ref ? { runnerRef: ref } : {}),
          }
        }
        return {
          ok: true,
          runner: runner.name,
          runner_path: runnerPath,
          files: result.files,
          bytes: result.bytes,
          ...(result.note ? { note: result.note } : {}),
          ...(ref ? { runnerRef: ref } : {}),
        }
      },
    },

    {
      name: "runner_exec",
      description:
        "Run a shell command in the conversation's remote runner workspace - a machine with real toolchains, not the " +
        "phone. The environment starts automatically on first use as an EMPTY directory and is reused afterwards; " +
        "there is no separate start/stop tool and nothing is pre-installed, so run your own setup commands. " +
        "The runner may prepend its own setup commands to yours (you do not control them); their output is included. " +
        "Returns the exit code and the last 32 KB of output (earlier output is dropped with a marker). " +
        "Closing the connection terminates the command, so the user stopping the turn also stops it here. " +
        "Commands in the same environment run one at a time (they queue). " +
        "Timeout is clamped to 10-1800 seconds (default 300).",
      parameters: {
        type: "object",
        properties: {
          cmd: { type: "string", description: "Shell command to run, e.g. `npm run build` (executed through `/bin/sh -c`)" },
          timeout_s: { type: "integer", description: "Timeout in seconds (clamped to 10-1800, default 300)" },
          runner_id: { type: "string", description: "Registry id from list_runners (required on every call)." },
        },
        required: ["cmd", "runner_id"],
      },
      execute: async (args, ctx) => {
        const gate = await gateGeneric("runner_exec", ctx)
        if (!gate.ok) return gate
        const cmd = asString(args.cmd)
        if (!cmd.trim()) return { ok: false, error: "Missing required argument: cmd" }
        const timeoutSec = asInt(args.timeout_s)
        const timeoutMs = timeoutSec ? timeoutSec * 1000 : RUNNER_LIMITS.execDefaultMs
        const runnerId = asString(args.runner_id).trim()

        const resolved = await resolveRunner(runnerId, ctx.signal)
        if (!resolved.ok || !resolved.runner) return { ok: false, error: resolved.error }
        const runner = resolved.runner

        // Agent-mode gate ran above (runner_exec is Runner-class); it CAN disturb the host - the tool description says so.
        const result = await runExec(projectId, ctx.convId, runner, cmd, timeoutMs, () => {}, ctx.signal)
        // Display-only binding for the runner strip (rule 42): on the part only, never in `result`.
        const ref = liveBinding(projectId, ctx.convId)
        if (!result.ok) {
          return {
            ok: false,
            error: result.error ?? "The command failed",
            ...(result.cancelled ? { cancelled: true } : {}),
            ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
            ...(result.output ? { output: tailOutput(result.output) } : {}),
            ...(ref ? { runnerRef: ref } : {}),
          }
        }
        return {
          ok: true,
          runner: runner.name,
          exitCode: result.exitCode ?? 0,
          output: tailOutput(result.output ?? ""),
          ...(result.note ? { note: result.note } : {}),
          ...(ref ? { runnerRef: ref } : {}),
        }
      },
    },

    {
      name: "runner_download",
      description:
        "Copy files from the runner workspace back into the Project. `runner_path` is a file or directory in the " +
        "workspace (e.g. `dist`); `project_dir` is the Project directory that receives it (omit for the Project " +
        "root), preserving sub-structure. Limits: 50 MB / 200 files; all files land or none do. " +
        "Use runner_exec to inspect what exists before downloading.",
      parameters: {
        type: "object",
        properties: {
          runner_path: { type: "string", description: "File or directory inside the runner workspace (e.g. `dist`)" },
          project_dir: { type: "string", description: "Project-relative destination directory (omit for the Project root)" },
          runner_id: { type: "string", description: "Registry id from list_runners (required on every call)." },
        },
        required: ["runner_path", "runner_id"],
      },
      execute: async (args, ctx) => {
        const runnerPath = asString(args.runner_path).trim()
        if (!runnerPath) return { ok: false, error: "Missing required argument: runner_path" }
        const projectDir = asString(args.project_dir).trim()
        const runnerId = asString(args.runner_id).trim()

        const resolved = await resolveRunner(runnerId, ctx.signal)
        if (!resolved.ok || !resolved.runner) return { ok: false, error: resolved.error }
        const runner = resolved.runner

        const fetched = await runDownload(projectId, ctx.convId, runner, runnerPath, ctx.signal)
        // Display-only binding for the runner strip (rule 42): on the part only, never in `result`.
        const ref = liveBinding(projectId, ctx.convId)
        if (!fetched.ok || !fetched.zipPath) {
          return {
            ok: false,
            error: fetched.error ?? "The download failed",
            ...(fetched.cancelled ? { cancelled: true } : {}),
            ...(ref ? { runnerRef: ref } : {}),
          }
        }

        const stagingDir = await stageRunnerDir("extract")
        const plan = await planDownload(projectId, fetched.zipPath, projectDir, stagingDir)
        await dropRunnerStaging(fetched.zipPath.slice(0, fetched.zipPath.lastIndexOf("/")))
        if (!plan.ok) {
          await dropRunnerStaging(stagingDir)
          return { ok: false, error: plan.error ?? "The downloaded archive could not be unpacked" }
        }

        const approved = await requestRunnerDownloadConfirmation(
          {
            tool: "runner_download",
            toolCallId: ctx.toolCallId,
            projectId,
            convId: ctx.convId,
            runnerName: runner.name,
            runnerPath,
            stagingDir,
            files: plan.writes.map((w) => ({
              runnerPath: w.entryPath,
              projectPath: w.projectPath,
              bytes: w.bytes,
              overwrite: w.overwrite,
            })),
          },
          ctx.agentModeId
        )
        if (!approved) {
          await dropRunnerStaging(stagingDir)
          return {
            ok: false,
            rejected: true,
            error: USER_REJECTED_ERROR,
            ...(ref ? { runnerRef: ref } : {}),
          }
        }

        try {
          const written = await commitDownload(plan.writes)
          return {
            ok: true,
            runner: runner.name,
            files: written.written,
            bytes: written.bytes,
            ...(fetched.note ? { note: fetched.note } : {}),
            ...(ref ? { runnerRef: ref } : {}),
          }
        } catch (err: any) {
          return {
            ok: false,
            error: `Could not write the downloaded files: ${String(err?.message ?? err)}`,
            ...(ref ? { runnerRef: ref } : {}),
          }
        } finally {
          await dropRunnerStaging(stagingDir)
        }
      },
    },
  ]
  // Rule 40 (runnerEnabled removed 2026-11-28): the four runner tools are ALWAYS in the model's list -
  // even with zero configured runners (the user decided "tool 永远存在即使 list 空"); permission-wise they are
  // Runner-class in the agent mode, and `list_runners` answers its own "no active runner" line when nothing is
  // reachable. Their descriptions are compile-time constants (no injected runner/tag summary).
  return tools
}
