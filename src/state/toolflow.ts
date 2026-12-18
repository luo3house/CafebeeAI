/**
 * toolflow: the per-tool-call user-confirmation bridge (inline on the tool_call card, no dialog). The gate is
 * the AGENT MODE (core/agent-modes.ts), tri-state: every tool call checks `permissionFor(agentModeId, tool)` -
 * approve = run immediately (no card ever appears), deny = refuse immediately (terminal Rejected card, no
 * pending item, no notification), ask = pause on a pending card. The mode is read per call from the
 * conversation binding (a mode switch takes effect on not-yet-executed calls at once).
 * A missing/unknown tool key in a mode reads as OFF (approval required) - the conservative default.
 *
 * Card forms by tool (the pending queue matches by toolCallId to the owning tool card):
 *   write/edit/delete/download/zip/run_javascript/runner_upload/runner_download keep their rich hub cards
 *   ([Reject][Approve] - and [Reject][Open][Approve] for download; Open is inspection-only);
 *   read_file/list_files/search_files/list_runners/runner_exec get the GENERIC card: [Reject][Approve] with a
 *   "The call runs after approval." approvalNote on the ToolDetail page.
 * A pending item is the "awaiting confirmation" state itself (tool cards query the queue by toolCallId to render buttons);
 * "don't ask again in this session" and WriteToolScope were removed along with the dialog.
* The pending union is discriminated on `tool`: write/edit/download carry path/url/overwrite, delete carries path + the frozen
 * `isDirectory` flag (drives the ToolDetail approvalNote warning copy), zip_directory carries the frozen base/paths/output + the
 * request-time plan counts (approvalNote copy), run_javascript carries the frozen `code` snapshot,
 * runner_upload carries the frozen file list + destination, runner_download carries the staging dir + per-file overwrite flags.
 * Download-only transient channel: `progress` (toolCallId → bytes) is fed by the blob-util stream progress handler while a
 * download runs; in-memory display only (never persisted, cleared when the tool settles), read by the card only at Running.
 * Stop/preempt/abort wrap-up clears only this conversation's pending items (cancelWriteConfirmationsFor), leaving other parallel conversations untouched.
 */
import { proxy } from "valtio"
import { kAgentModeStore } from "../core/agent-modes"
import { notifyHumanWait } from "./notifications"
import type { ToolCallKind } from "../core/chats"

/**
 * Unified reject result text for EVERY tool (en-US, model-facing; rule 14). One string on purpose: a human
 * rejection and an agent-mode `deny` must be indistinguishable to the model, so it never reads "the user said
 * no just now" from an automatic refusal and re-asks.
 */
export const USER_REJECTED_ERROR = "This call was rejected"

export type WriteToolName = "write_file" | "edit_file" | "download_file" | "delete_file"

/** Tools whose only gate is the generic [Reject][Approve] card (no rich frozen-snapshot hub) */
export type GenericGateTool = "read_file" | "list_files" | "search_files" | "git_diff" | "list_runners" | "runner_exec"

interface PendingBase {
  id: string
  /** Tool cards match on this (= tool_call part.id); the unique identifier of the awaiting-confirmation state */
  toolCallId: string
  projectId: string
  convId: string
  createdAt: number
}

export interface PendingWriteConfirmation extends PendingBase {
  tool: "write_file" | "edit_file" | "download_file"
  path: string
  /** write_file: full content; edit_file: new_string; download_file: none (the file is only fetched after approval) */
  content?: string
  /** edit_file: old_string */
  oldContent?: string
  /** download_file: source URL (the Open button and the preview show it) */
  url?: string
  overwrite: boolean
}

export interface PendingEvalConfirmation extends PendingBase {
  tool: "run_javascript"
  /** Frozen code snapshot - approval executes exactly this (rule 4 frozen-snapshot semantics) */
  code: string
}

/** One file a runner upload would send (the frozen list the human approved) */
export interface PendingRunnerUploadFile {
  /** Project-relative source path */
  projectPath: string
  bytes: number
}

/**
 * runner_upload (rule 40): the upload LEAVES the device, so it is a confirmation card like a write. The frozen
 * snapshot is the file list + destination; approval re-packs and sends exactly that (rule 4 semantics applied to a
 * transfer).
 */
export interface PendingRunnerUpload extends PendingBase {
  tool: "runner_upload"
  /** Runner endpoint name, shown so the human knows where the bytes go */
  runnerName: string
  runnerPath: string
  files: PendingRunnerUploadFile[]
  totalBytes: number
}

/** One file a runner download would write into the Project (with the overwrite flag the human sees) */
export interface PendingRunnerDownloadFile {
  runnerPath: string
  projectPath: string
  bytes: number
  overwrite: boolean
}

/**
 * runner_download (rule 40): writes into the Project, so it is the same trust shape as build_project's write-back was
 * - a file list with destinations and overwrite warnings, committed all-or-nothing on Approve.
 */
export interface PendingRunnerDownload extends PendingBase {
  tool: "runner_download"
  runnerName: string
  /** Source path inside the runner workspace */
  runnerPath: string
  files: PendingRunnerDownloadFile[]
  /** Cache directory holding the extracted bytes; discarded when the approval settles either way */
  stagingDir: string
}

export interface PendingDeleteConfirmation extends PendingBase {
  tool: "delete_file"
  path: string
  /** Frozen at request time: drives the ToolDetail approvalNote copy (file = "This cannot be undone." / folder = recursive warning) */
  isDirectory: boolean
}

/**
 * Generic gate card for the tools with no rich frozen-snapshot hub (read_file / list_files / search_files /
 * list_runners / runner_exec): [Reject][Approve] + a "The call runs after approval." approvalNote on ToolDetail.
 * Approve runs the call with its original arguments (reads are non-destructive; nothing is frozen).
 */
export interface PendingGenericConfirmation extends PendingBase {
  tool: GenericGateTool
}

/**
 * zip_directory (rule 43): packs a Project selection into a .zip inside the Project, so it is a write
 * confirmation card. The frozen snapshot is the resolved base + paths + output (rule 4); the walk + zipSync + write run
 * at Approve time, and the request-time plan counts ride the card as the approvalNote ("N files · M bytes as
 * of request time. The archive is created after approval.").
 */
export interface PendingZipConfirmation extends PendingBase {
  tool: "zip_directory"
  /** Project-relative naming root (`.` = project root); entry names are paths relative to it */
  base: string
  /** Project-relative selected items (frozen); omitted = everything under `base` */
  paths?: string[]
  /** Project-relative output .zip path (resolved, `.zip` suffix normalized) */
  output: string
  overwrite: boolean
  /** Request-time plan counts (display only - the archive is built after approval) */
  fileCount: number
  totalBytes: number
}

export type PendingToolConfirmation =
  | PendingWriteConfirmation
  | PendingEvalConfirmation
  | PendingDeleteConfirmation
  | PendingZipConfirmation
  | PendingRunnerUpload
  | PendingRunnerDownload
  | PendingGenericConfirmation

/** download_file transfer progress (toolCallId → bytes); total = 0 means the server sent no usable Content-Length */
export interface DownloadProgress {
  received: number
  total: number
}

type Resolver = (approved: boolean) => void

interface ToolflowState {
  pending: PendingToolConfirmation[]
  resolvers: Record<string, Resolver>
  progress: Record<string, DownloadProgress>
}

export const toolflow = proxy<ToolflowState>({
  pending: [],
  resolvers: {},
  progress: {},
})

function requestConfirmation(
req:
    | Omit<PendingWriteConfirmation, "id" | "createdAt">
    | Omit<PendingEvalConfirmation, "id" | "createdAt">
    | Omit<PendingDeleteConfirmation, "id" | "createdAt">
    | Omit<PendingZipConfirmation, "id" | "createdAt">
    | Omit<PendingRunnerUpload, "id" | "createdAt">
    | Omit<PendingRunnerDownload, "id" | "createdAt">
    | Omit<PendingGenericConfirmation, "id" | "createdAt">,
  agentModeId: string
): Promise<boolean> {
  // Agent mode gate (tri-state, rule 4): approve = run immediately with no card; deny = refuse immediately
  // (never enters the pending queue and never notifies - nobody is being asked) and the transcript shows the
  // same terminal Rejected card a human rejection produces; ask = park on the approval card below.
  const permission = kAgentModeStore().permissionFor(agentModeId, req.tool)
  if (permission === "approve") return Promise.resolve(true)
  if (permission === "deny") return Promise.resolve(false)
  return new Promise((resolve) => {
    const item = {
      ...req,
      id: `wf_${Math.random().toString(36).slice(2)}`,
      createdAt: Date.now(),
    } as PendingToolConfirmation
    toolflow.pending.push(item)
    toolflow.resolvers[item.id] = resolve
    // "Needs attention" notification (no-op when off or when this is the bound conversation in the foreground)
    notifyHumanWait(item.projectId, item.convId)
  })
}

export function requestWriteConfirmation(
  req: Omit<PendingWriteConfirmation, "id" | "createdAt">,
  agentModeId: string
): Promise<boolean> {
  return requestConfirmation(req, agentModeId)
}

/** Same bridge as write confirmation (the agent-mode gate governs it too); the card renders [Reject][Approve] and the ToolDetail approvalNote carries the delete warning */
export function requestDeleteConfirmation(req: Omit<PendingDeleteConfirmation, "id" | "createdAt">, agentModeId: string): Promise<boolean> {
  return requestConfirmation(req, agentModeId)
}

/** Same bridge as write confirmation (the agent-mode gate governs it too); the card renders [Reject][Open][Approve] for it */
export function requestDownloadConfirmation(
  req: Omit<PendingWriteConfirmation, "id" | "createdAt" | "content" | "oldContent"> & { tool: "download_file"; url: string },
  agentModeId: string
): Promise<boolean> {
  return requestConfirmation(req, agentModeId)
}

/** Same bridge again (the agent-mode gate governs it too); the card renders [Reject][Approve] and carries the frozen code snapshot */
export function requestEvalConfirmation(req: Omit<PendingEvalConfirmation, "id" | "createdAt">, agentModeId: string): Promise<boolean> {
  return requestConfirmation(req, agentModeId)
}

/** zip_directory approval (rule 43): the .zip lands in the Project, so this is the write bridge (the agent-mode gate governs it too) */
export function requestZipConfirmation(req: Omit<PendingZipConfirmation, "id" | "createdAt">, agentModeId: string): Promise<boolean> {
  return requestConfirmation(req, agentModeId)
}

/**
 * Generic gate for read_file / list_files / search_files / list_runners / runner_exec (the agent-mode gate
 * governs it too): the card renders [Reject][Approve], Approve runs the call with its original arguments.
 */
export function requestApproval(
  req: Omit<PendingGenericConfirmation, "id" | "createdAt">,
  agentModeId: string
): Promise<boolean> {
  return requestConfirmation(req, agentModeId)
}

/**
 * runner_upload approval (rule 40). Same bridge, so the agent-mode gate governs it too - the destination is
 * an endpoint the user configured themselves, which is why per-file approval would be a tax rather than a safeguard.
 */
export function requestRunnerUploadConfirmation(
  req: Omit<PendingRunnerUpload, "id" | "createdAt">,
  agentModeId: string
): Promise<boolean> {
  return requestConfirmation(req, agentModeId)
}

/** runner_download approval: the files land in the Project, so this one is a write-class gate. */
export function requestRunnerDownloadConfirmation(
  req: Omit<PendingRunnerDownload, "id" | "createdAt">,
  agentModeId: string
): Promise<boolean> {
  return requestConfirmation(req, agentModeId)
}

export function resolveWriteConfirmation(id: string, approved: boolean): void {
  const resolver = toolflow.resolvers[id]
  toolflow.pending = toolflow.pending.filter((p) => p.id !== id)
  delete toolflow.resolvers[id]
  resolver?.(approved)
}

export function setDownloadProgress(toolCallId: string, received: number, total: number): void {
  toolflow.progress[toolCallId] = { received, total }
}

export function clearDownloadProgress(toolCallId: string): void {
  delete toolflow.progress[toolCallId]
}

/** Whether this conversation has a pending tool confirmation (used by the input bar / badges) */
export function hasPendingWriteFor(projectId: string, convId: string, kind?: ToolCallKind): boolean {
  return toolflow.pending.some((p) => p.projectId === projectId && p.convId === convId && (!kind || p.tool === kind))
}

/** Stop/preempt/wrap-up: clears only this conversation's leftover pending items, resolving them as rejected (idempotent, other parallel conversations unaffected) */
export function cancelWriteConfirmationsFor(projectId: string, convId: string): void {
  const keep: PendingToolConfirmation[] = []
  for (const item of toolflow.pending) {
    if (item.projectId === projectId && item.convId === convId) {
      const resolver = toolflow.resolvers[item.id]
      delete toolflow.resolvers[item.id]
      resolver?.(false)
    } else {
      keep.push(item)
    }
  }
  toolflow.pending = keep
}
