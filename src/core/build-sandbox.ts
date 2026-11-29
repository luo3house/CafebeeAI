/**
 * Build sandbox file plumbing (rule 40): what goes IN to the container, where artifacts are STAGED on the way out.
 *
 * Mount (Project -> container) is deliberately lossy: `.git` (the repository history would dominate every mount),
 * `node_modules` (the container installs its own), known-binary extensions and anything over 2 MB are excluded,
 * because a text build only ever reads sources and configs. Caps are enforced up front and REPORTED, never
 * silently truncated - a partial mount would produce a build that "fails" for invisible reasons.
 *
 * Artifacts (container -> Project) are staged under `CacheDir/exports/` first: the same TTL-swept area every other
 * cache write uses, so a crash mid-transfer ages out on its own. Approval then moves the staged bytes into the
 * Project - approval is the only thing that writes, exactly like write_file's frozen snapshot.
 */
import ReactNativeBlobUtil from "react-native-blob-util"
import { joinPath, listDir, isDirectory, statOf, readBytes, ensureDir, unlinkRecursive, exists } from "./fs"
import { projectRoot, normalizeProjectRelPath } from "./projects"
import { isLikelyBinaryExtension, RESERVED_SEGMENTS } from "./paths"
import { bytesToBase64 } from "./base64"
import { BUILD_LIMITS } from "./build-limits"
import { sweepShareCache } from "./import-export"

export interface MountEntry {
  /** Path inside the container, relative and forward-slashed */
  path: string
  size: number
  /** Pre-encoded slices, ready to postMessage one at a time */
  chunks: string[]
}

export type MountPlan =
  | { ok: true; entries: MountEntry[]; totalBytes: number; skipped: number }
  | { ok: false; error: string }

const SKIPPED_DIRS = new Set(["node_modules"])

function chunkB64(bytes: number[]): string[] {
  const chunk = BUILD_LIMITS.chunkBytes
  const out: string[] = []
  for (let i = 0; i < bytes.length; i += chunk) {
    out.push(bytesToBase64(bytes.slice(i, Math.min(bytes.length, i + chunk))))
  }
  return out.length > 0 ? out : [""]
}

/** Recursively collect mountable files under `subpath` (project-relative, "" or absent = the whole project). */
export async function planMount(projectId: string, subpath?: string): Promise<MountPlan> {
  return planMountAt(projectRoot(projectId), subpath)
}

/** Same plan against an absolute directory: the Debug harness mounts its own fixture without a Project. */
export async function planMountAt(root: string, subpath?: string): Promise<MountPlan> {
  const rel = normalizeProjectRelPath(subpath ?? "")
  if (rel === null) return { ok: false, error: `Invalid path: ${subpath ?? ""}` }
  const base = rel ? joinPath(root, rel) : root
  const entries: MountEntry[] = []
  let totalBytes = 0
  let skipped = 0
  let overflow: string | null = null

  async function walk(dir: string, prefix: string): Promise<void> {
    let names: string[]
    try {
      names = await listDir(dir)
    } catch {
      return
    }
    for (const name of names.sort()) {
      if (overflow) return
      const full = joinPath(dir, name)
      const childRel = prefix ? `${prefix}/${name}` : name
      if (RESERVED_SEGMENTS.has(name) || SKIPPED_DIRS.has(name)) {
        skipped++
        continue
      }
      if (await isDirectory(full)) {
        await walk(full, childRel)
        continue
      }
      const st = await statOf(full)
      const size = Number(st?.size ?? 0)
      if (!Number.isFinite(size) || size <= 0) continue
      if (size > BUILD_LIMITS.mountMaxFileBytes || isLikelyBinaryExtension(name)) {
        skipped++
        continue
      }
      if (entries.length >= BUILD_LIMITS.mountMaxFiles) {
        overflow = `Too many files to mount (over ${BUILD_LIMITS.mountMaxFiles}): mount a subdirectory instead`
        return
      }
      if (totalBytes + size > BUILD_LIMITS.mountTotalBytes) {
        overflow = `Too much to mount (over ${Math.round(BUILD_LIMITS.mountTotalBytes / (1024 * 1024))} MB): mount a subdirectory instead`
        return
      }
      let bytes: number[]
      try {
        bytes = await readBytes(full)
      } catch {
        skipped++
        continue
      }
      entries.push({ path: childRel, size: bytes.length, chunks: chunkB64(bytes) })
      totalBytes += bytes.length
    }
  }

  if (await isDirectory(base)) {
    await walk(base, rel)
    if (overflow) return { ok: false, error: overflow }
  } else {
    const st = await statOf(base)
    const size = Number(st?.size ?? 0)
    if (!Number.isFinite(size) || size <= 0) return { ok: false, error: `File not found: ${subpath ?? ""}` }
    if (size > BUILD_LIMITS.mountMaxFileBytes) {
      return { ok: false, error: `File too large to mount (over ${Math.round(BUILD_LIMITS.mountMaxFileBytes / 1024)} KB)` }
    }
    const bytes = await readBytes(base)
    entries.push({ path: rel, size: bytes.length, chunks: chunkB64(bytes) })
    totalBytes = bytes.length
  }

  if (entries.length === 0) {
    return { ok: false, error: "Nothing to mount: the project has no text files the sandbox can build" }
  }
  return { ok: true, entries, totalBytes, skipped }
}

let stagingSeq = 0

/** Fresh staging directory for one build's artifacts (`CacheDir/exports/`, TTL-swept like every cache write). */
export async function createBuildStaging(): Promise<string> {
  await sweepShareCache().catch(() => {})
  const dir = `${ReactNativeBlobUtil.fs.dirs.CacheDir}/exports/build_${Date.now()}_${stagingSeq++}`
  await ensureDir(dir)
  return dir
}

/** Staging file path for one artifact (illegal characters flattened; the sandbox tree is re-created inside). */
export function stagingPath(stagingDir: string, sandboxPath: string): string {
  const safe = sandboxPath.replace(/^\/+/, "").replace(/[^A-Za-z0-9._/-]/g, "_")
  return joinPath(stagingDir, safe)
}

export async function dropStaging(stagingDir: string): Promise<void> {
  if (!stagingDir) return
  if (await exists(stagingDir)) await unlinkRecursive(stagingDir).catch(() => {})
}

/** Project-relative target guard: inside the project, never `.git`, never an escape. Throws on refusal. */
export function resolveArtifactTarget(projectId: string, projectPath: string): string {
  const rel = normalizeProjectRelPath(projectPath)
  if (rel === null) throw new Error(`Invalid path: ${projectPath}`)
  if (!rel) throw new Error(`Invalid path: ${projectPath}`)
  const target = joinPath(projectRoot(projectId), rel)
  if (target === projectRoot(projectId)) throw new Error(`Invalid path: ${projectPath}`)
  return target
}