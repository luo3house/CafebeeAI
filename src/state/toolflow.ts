/**
 * toolflow: the `write_file` / `edit_file` / `delete_file` / `download_file` / `zip_directory` / `run_javascript` user-confirmation bridge (inline in the tool_call card, no dialog).
 * Two-layer approval (highest priority first):
 *   1. App-level auto-approve switch (settings.autoApproveWrites) → short-circuit pass, never queued;
 *   2. Per-card confirmation (default): the pending queue matches by toolCallId to the owning tool card, which shows
 *      approve/reject ([Reject][Approve] write/edit/delete/run_javascript, [Reject][Open][Approve] download; Open is inspection-only).
 * A pending item is the "awaiting confirmation" state itself (same shape as formflow; tool cards query the queue by toolCallId to render buttons);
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
import { settings } from "./settings"
import { notifyHumanWait } from "./notifications"
import type { ToolCallKind } from "../core/chats"

export type WriteToolName = "write_file" | "edit_file" | "download_file" | "delete_file"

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
): Promise<boolean> {
  if (settings.autoApproveWrites) return Promise.resolve(true)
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
  req: Omit<PendingWriteConfirmation, "id" | "createdAt">
): Promise<boolean> {
  return requestConfirmation(req)
}

/** Same bridge as write confirmation (auto-approve governs it too); the card renders [Reject][Approve] and the ToolDetail approvalNote carries the delete warning */
export function requestDeleteConfirmation(req: Omit<PendingDeleteConfirmation, "id" | "createdAt">): Promise<boolean> {
  return requestConfirmation(req)
}

/** Same bridge as write confirmation (auto-approve governs it too); the card renders [Reject][Open][Approve] for it */
export function requestDownloadConfirmation(
  req: Omit<PendingWriteConfirmation, "id" | "createdAt" | "content" | "oldContent"> & { tool: "download_file"; url: string }
): Promise<boolean> {
  return requestConfirmation(req)
}

/** Same bridge again (auto-approve governs it too); the card renders [Reject][Approve] and carries the frozen code snapshot */
export function requestEvalConfirmation(req: Omit<PendingEvalConfirmation, "id" | "createdAt">): Promise<boolean> {
  return requestConfirmation(req)
}

/** zip_directory approval (rule 43): the .zip lands in the Project, so this is the write bridge (auto-approve governs it too) */
export function requestZipConfirmation(req: Omit<PendingZipConfirmation, "id" | "createdAt">): Promise<boolean> {
  return requestConfirmation(req)
}



/**
 * runner_upload approval (rule 40). Same bridge, so `settings.autoApproveWrites` governs it too - the destination is
 * an endpoint the user configured themselves, which is why per-file approval would be a tax rather than a safeguard.
 */
export function requestRunnerUploadConfirmation(
  req: Omit<PendingRunnerUpload, "id" | "createdAt">
): Promise<boolean> {
  return requestConfirmation(req)
}

/** runner_download approval: the files land in the Project, so this one is always asked for. */
export function requestRunnerDownloadConfirmation(
  req: Omit<PendingRunnerDownload, "id" | "createdAt">
): Promise<boolean> {
  return requestConfirmation(req)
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
