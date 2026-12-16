/**
 * zip_directory packing core (the `zip_directory` tool in `llm/tools.ts`, rule 43): pack a Project directory
 * into a .zip whose FIRST LEVEL is the directory's direct contents - the directory itself is never a wrapper
 * entry (the same "no wrapper" shape as packProjectPath's upload zips).
 *
 * Deliberate semantics (kept identical in the Debug demo):
 * - `.git` (RESERVED_SEGMENTS) is skipped at every depth; every other dot entry packs like any file (rule 19).
 * - Empty directories are not stored (fflate records are file-only; parity with buildProjectZip / packProjectPath).
 * - One optional `excludeAbs` file is left out (an output .zip landing inside the packed tree must not eat its old self).
 * - Hard caps fail fast with the actual numbers in the message (rule 40 style) - never silent truncation.
 *
 * Memory: `zipSync` is whole-batch (peak ~= 2x input), which is why the default caps stay conservative
 * (128 MB / 10 000 files). A streaming `Zip` writer is the upgrade path if real packs ever outgrow it.
 */
import { zipSync } from "fflate"
import { isDirectory, joinPath, listDir, readU8, statOf } from "./fs"
import { RESERVED_SEGMENTS, normalizeRelativePath } from "./paths"

export interface ZipPackLimits {
  maxBytes: number
  maxFiles: number
}

export const ZIP_DIR_LIMITS: ZipPackLimits = { maxBytes: 128 * 1024 * 1024, maxFiles: 10000 }

export interface ZipPackFile {
  /** Archive entry name (slash-separated, no wrapper level) */
  archivePath: string
  bytes: number
}

export interface ZipCollectResult {
  ok: boolean
  error?: string
  /** Archive entries (empty when `read: false`) */
  records: Record<string, Uint8Array>
  files: ZipPackFile[]
  totalBytes: number
}

export interface ZipPackResult extends ZipCollectResult {
  /** The compressed bytes (present only when the collect succeeded) */
  zip?: Uint8Array
}

export interface ZipPackOptions {
  /** Absolute path of one file to leave out (the output .zip when it lands inside the packed tree) */
  excludeAbs?: string
  /** `false` = count-only plan (statOf, no content read) - the request-time numbers behind the approval note */
  read?: boolean
  limits?: ZipPackLimits
}

/** Compact size for cap messages (en-US, model-facing): "512 bytes" / "4 KB" / "1.5 MB" */
function formatSize(n: number): string {
  if (n >= 1024 * 1024) return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`
  if (n >= 1024) return `${Math.round((n / 1024) * 10) / 10} KB`
  return `${n} bytes`
}

/**
 * Project-relative path -> absolute path for the zip tool's dir/output arguments. Unlike `resolveToolPath`
 * (llm/tools.ts) an EMPTY normalized path is legal here and means the project root (`.`); `..` is clamped by
 * `normalizeRelativePath` (the result can never climb above `root`) and `.git` segments are refused (null).
 */
export function resolveZipRelPath(root: string, relPath: string): string | null {
  const normalized = normalizeRelativePath(relPath)
  if (normalized.split("/").some((seg) => RESERVED_SEGMENTS.has(seg))) return null
  return normalized ? joinPath(root, normalized) : root
}

/**
 * Walk `absDir` and build the pack plan. The directory itself is NOT part of the entry names - the first
 * level of the archive is its direct contents.
 */
export async function collectDirForZip(absDir: string, opts: ZipPackOptions = {}): Promise<ZipCollectResult> {
  const limits = opts.limits ?? ZIP_DIR_LIMITS
  const read = opts.read !== false
  const records: Record<string, Uint8Array> = {}
  const files: ZipPackFile[] = []
  let totalBytes = 0
  const fail = (error: string): ZipCollectResult => ({ ok: false, error, records: {}, files: [], totalBytes: 0 })

  const addFile = async (fullPath: string, archivePath: string): Promise<string | null> => {
    if (files.length >= limits.maxFiles) {
      return `Too many files to zip (over ${limits.maxFiles}); pack a subdirectory instead.`
    }
    const st = await statOf(fullPath)
    const size = Number(st?.size ?? 0)
    totalBytes += size
    if (totalBytes > limits.maxBytes) {
      return `Too large to zip (over ${formatSize(limits.maxBytes)}); pack a subdirectory instead.`
    }
    if (read) records[archivePath] = await readU8(fullPath)
    files.push({ archivePath, bytes: size })
    return null
  }

  const walk = async (dir: string, prefix: string): Promise<string | null> => {
    for (const name of await listDir(dir)) {
      if (RESERVED_SEGMENTS.has(name)) continue
      const full = joinPath(dir, name)
      if (opts.excludeAbs && full === opts.excludeAbs) continue
      const archivePath = prefix ? `${prefix}/${name}` : name
      if (await isDirectory(full)) {
        const err = await walk(full, archivePath)
        if (err) return err
      } else {
        const err = await addFile(full, archivePath)
        if (err) return err
      }
    }
    return null
  }

  try {
    const err = await walk(absDir, "")
    if (err) return fail(err)
    return { ok: true, records, files, totalBytes }
  } catch (err: any) {
    return fail(`Zip failed: ${String(err?.message ?? err)}`)
  }
}

/** Collect + compress in one call (the zip tool's Approve path). */
export async function packDirToZip(absDir: string, opts: ZipPackOptions = {}): Promise<ZipPackResult> {
  const plan = await collectDirForZip(absDir, { ...opts, read: true })
  if (!plan.ok) return plan
  return { ...plan, zip: zipSync(plan.records, { level: 6 }) }
}
