/**
 * Unified zip packing core (rule 43) for the `zip_directory` tool (`llm/tools.ts`) and `runner_upload`
 * (`core/runner-client.ts` packProjectPath): pack a SELECTED part of a Project into a .zip whose entry names are
 * paths relative to a `base` directory - `base` itself is never a wrapper entry (its direct contents are the
 * archive's first level).
 *
 * Grammar (shared by both tools):
 * - `base` (required, project-relative, `.` = project root) is the naming root AND the default selection root.
 * - `paths` (optional, project-relative files or directories) selects a subset; omitted / empty = everything under
 *   `base`. Every item must resolve INSIDE `base` (`base` itself is legal = its contents, no wrapper); an outside
 *   item is a hard error naming both paths - never silently renamed or skipped.
 * - Entry name = item path minus the `base` prefix (injective, so two different files can never collide on an
 *   entry name; overlapping selections such as `src` + `src/a.ts` de-duplicate by entry name).
 *
 * Deliberate semantics (kept identical in the Debug demo):
 * - `.git` (RESERVED_SEGMENTS) is refused as an argument and skipped at every walk depth; every other dot entry
 *   packs like any file (rule 19).
 * - Empty directories are not stored (fflate records are file-only; parity with buildProjectZip).
 * - One optional `excludeAbs` file is left out (an output .zip landing inside the packed tree must not eat its old self).
 * - Hard caps fail fast with the actual numbers in the message (rule 40 style) - never silent truncation.
 * - `..` is clamped by `normalizeRelativePath` (the app-wide escape semantic): `../x` becomes `x`.
 *
 * Memory: `zipSync` is whole-batch (peak ~= 2x input), which is why the default caps stay conservative
 * (128 MB / 10 000 files). A streaming `Zip` writer is the upgrade path if real packs ever outgrow it.
 */
import { zipSync } from "fflate"
import { exists, isDirectory, joinPath, listDir, readU8, statOf } from "./fs"
import { RESERVED_SEGMENTS, normalizeRelativePath } from "./paths"

export interface ZipPackLimits {
  maxBytes: number
  maxFiles: number
}

export const ZIP_DIR_LIMITS: ZipPackLimits = { maxBytes: 128 * 1024 * 1024, maxFiles: 10000 }

export interface ZipPackFile {
  /** Archive entry name (slash-separated, relative to `base`, no wrapper level) */
  archivePath: string
  /** Project-relative source path (display / manifest) */
  projectPath: string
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

export interface ZipSelectRequest {
  /** Project root (absolute) */
  root: string
  /** Project-relative naming root (required; `.` = project root) */
  base: string
  /** Project-relative subset (files or directories); omitted / empty = everything under `base` */
  paths?: string[]
  /** Absolute path of one file to leave out (the output .zip when it lands inside the packed tree) */
  excludeAbs?: string
  /** `false` = count-only plan (statOf, no content read) - the request-time numbers behind the approval note */
  read?: boolean
  limits?: ZipPackLimits
  /** Wording of cap/empty errors ("zip" = the zip tool, "upload" = runner_upload) */
  verb?: "zip" | "upload"
}

/** Compact size for cap messages (en-US, model-facing): "512 bytes" / "4 KB" / "1.5 MB" */
function formatSize(n: number): string {
  if (n >= 1024 * 1024) return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`
  if (n >= 1024) return `${Math.round((n / 1024) * 10) / 10} KB`
  return `${n} bytes`
}

/**
 * Project-relative path -> absolute path inside the project. Unlike `resolveToolPath` (llm/tools.ts) an EMPTY
 * normalized path is legal here and means the project root (`.`); `..` is clamped by `normalizeRelativePath`
 * (the result can never climb above `root`) and `.git` segments are refused (null).
 */
export function resolveZipRelPath(root: string, relPath: string): string | null {
  const normalized = normalizeRelativePath(relPath)
  if (normalized.split("/").some((seg) => RESERVED_SEGMENTS.has(seg))) return null
  return normalized ? joinPath(root, normalized) : root
}

/** Normalized project-relative path, or null when a RESERVED segment appears (mirrors resolveZipRelPath). */
function normalizeItem(raw: string): string | null {
  const normalized = normalizeRelativePath(raw)
  return normalized.split("/").some((seg) => RESERVED_SEGMENTS.has(seg)) ? null : normalized
}

/**
 * Walk the selection and build the pack plan. Entry names are the source paths minus the `base` prefix, so the
 * archive's first level is `base`'s direct contents (no wrapper) and a subset selection keeps its structure.
 */
export async function collectSelection(req: ZipSelectRequest): Promise<ZipCollectResult> {
  const limits = req.limits ?? ZIP_DIR_LIMITS
  const read = req.read !== false
  const verb = req.verb ?? "zip"
  const hint = verb === "zip" ? "pack" : "upload"
  const records: Record<string, Uint8Array> = {}
  const files: ZipPackFile[] = []
  const seen = new Set<string>()
  let totalBytes = 0
  const fail = (error: string): ZipCollectResult => ({ ok: false, error, records: {}, files: [], totalBytes: 0 })

  // `base`: the naming root AND the default selection root
  const baseNorm = normalizeItem(req.base)
  if (baseNorm === null) return fail(`Path is reserved and cannot be accessed by tools: ${req.base}`)
  const baseAbs = baseNorm ? joinPath(req.root, baseNorm) : req.root
  if (!(await exists(baseAbs))) return fail(`Path not found: ${req.base}`)
  if (!(await isDirectory(baseAbs))) return fail(`Path is a file, not a directory: ${req.base}`)

  // `paths`: subset items, each required to sit inside `base` (base itself = its contents, no wrapper)
  const items = (req.paths ?? []).map((p) => p.trim()).filter((p) => p.length > 0)
  const selections: { raw: string; norm: string; prefix: string }[] = []
  if (items.length === 0) {
    selections.push({ raw: req.base, norm: baseNorm, prefix: "" })
  } else {
    for (const raw of items) {
      const norm = normalizeItem(raw)
      if (norm === null) return fail(`Path is reserved and cannot be accessed by tools: ${raw}`)
      const inside = baseNorm === "" ? true : norm === baseNorm || norm.startsWith(`${baseNorm}/`)
      if (!inside) return fail(`Path "${raw}" is outside the base "${req.base}"`)
      const prefix = norm === baseNorm ? "" : baseNorm === "" ? norm : norm.slice(baseNorm.length + 1)
      selections.push({ raw, norm, prefix })
    }
  }

  const addFile = async (fullPath: string, archivePath: string): Promise<string | null> => {
    // Overlapping selections (`src` + `src/a.ts`) land on the same entry name: keep the first, count once
    if (seen.has(archivePath)) return null
    if (files.length >= limits.maxFiles) {
      return `Too many files to ${verb} (over ${limits.maxFiles}); ${hint} a subdirectory instead.`
    }
    const st = await statOf(fullPath)
    const size = Number(st?.size ?? 0)
    totalBytes += size
    if (totalBytes > limits.maxBytes) {
      return `Too large to ${verb} (over ${formatSize(limits.maxBytes)}); ${hint} a subdirectory instead.`
    }
    if (read) records[archivePath] = await readU8(fullPath)
    seen.add(archivePath)
    const projectPath = fullPath.slice(req.root.length + 1)
    files.push({ archivePath, projectPath, bytes: size })
    return null
  }

  const walk = async (dir: string, prefix: string): Promise<string | null> => {
    for (const name of await listDir(dir)) {
      if (RESERVED_SEGMENTS.has(name)) continue
      const full = joinPath(dir, name)
      if (req.excludeAbs && full === req.excludeAbs) continue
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
    for (const sel of selections) {
      const abs = sel.norm ? joinPath(req.root, sel.norm) : req.root
      if (!(await exists(abs))) return fail(`Path not found: ${sel.raw}`)
      if (await isDirectory(abs)) {
        const err = await walk(abs, sel.prefix)
        if (err) return fail(err)
      } else {
        const archivePath = sel.prefix || (sel.norm.split("/").pop() ?? "file")
        const err = await addFile(abs, archivePath)
        if (err) return fail(err)
      }
    }
    return { ok: true, records, files, totalBytes }
  } catch (err: any) {
    return fail(`${verb === "zip" ? "Zip" : "Upload"} failed: ${String(err?.message ?? err)}`)
  }
}

/** Collect + compress in one call (the zip tool's Approve path). */
export async function packSelectionToZip(req: ZipSelectRequest): Promise<ZipPackResult> {
  const plan = await collectSelection({ ...req, read: true })
  if (!plan.ok) return plan
  return { ...plan, zip: zipSync(plan.records, { level: 6 }) }
}
