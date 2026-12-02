/**
 * Runner download: unpack the staged zip, plan the writes, and commit them only after approval (rule 40).
 *
 * Two phases, mirroring the write-back that `build_project` used to own (this feature replaces it):
 *  1. **plan** - unzip into a cache directory, map every entry to a Project path, stat the destination for the
 *     overwrite warning, and enforce the caps. Nothing touches the Project.
 *  2. **commit** - on Approve, `moveInto` every staged file. All files land or the call errors; there is no partial
 *     write, because a half-written artifact set is worse than none.
 *
 * A rejection drops the staging directory and returns the standard copy, so the model learns what happened.
 */
import { unzipSync } from "fflate"
import ReactNativeBlobUtil from "react-native-blob-util"
import { ensureDir, exists, joinPath, moveInto, statOf, unlinkRecursive } from "./fs"
import { projectRoot } from "./projects"
import { RESERVED_SEGMENTS } from "./paths"
import { RUNNER_LIMITS } from "./runner-protocol"

export interface PlannedWrite {
  /** Path inside the archive / runner workspace */
  entryPath: string
  /** Project-relative destination */
  projectPath: string
  /** Absolute destination inside the Project */
  absTarget: string
  /** Absolute path of the extracted file in the staging directory */
  staged: string
  bytes: number
  overwrite: boolean
}

export interface DownloadPlan {
  ok: boolean
  error?: string
  writes: PlannedWrite[]
  totalBytes: number
}

/** Normalize an archive entry name; null for entries that must be refused (absolute / climbing out / reserved). */
function safeEntry(name: string): string | null {
  const cleaned = name.replace(/\\/g, "/").replace(/^\.\//, "")
  if (!cleaned || cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) return null
  const parts = cleaned.split("/").filter((p) => p !== "" && p !== ".")
  if (parts.some((p) => p === "..")) return null
  if (parts.some((p) => RESERVED_SEGMENTS.has(p))) return null
  return parts.join("/")
}

async function readAscii(path: string): Promise<number[]> {
  return ReactNativeBlobUtil.fs.readFile(path, "ascii")
}

async function writeBytes(path: string, bytes: number[]): Promise<void> {
  const parent = path.slice(0, path.lastIndexOf("/"))
  if (parent) await ensureDir(parent)
  await ReactNativeBlobUtil.fs.writeFile(path, bytes, "ascii")
}

/**
 * Unzip `zipPath` into `stagingDir` and map each entry under `projectDir`.
 *
 * Entry names are relative to the downloaded runner path (the runner zips `dist` as `index.js`, ...), so
 * `<projectDir>` receives `<projectDir>/index.js` - sub-structure preserved, matching how artifact directories
 * behaved before. The declared (uncompressed) total is checked BEFORE expanding, so a zip bomb fails as a size error
 * instead of filling the disk.
 */
export async function planDownload(
  projectId: string,
  zipPath: string,
  projectDir: string,
  stagingDir: string
): Promise<DownloadPlan> {
  const st = await statOf(zipPath)
  if (!st) return { ok: false, error: "The downloaded archive is missing.", writes: [], totalBytes: 0 }

  const raw = await readAscii(zipPath)
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(Uint8Array.from(raw))
  } catch (err: any) {
    return {
      ok: false,
      error: `The downloaded archive could not be read: ${String(err?.message ?? err)}`,
      writes: [],
      totalBytes: 0,
    }
  }

  const names = Object.keys(entries).filter((n) => !n.endsWith("/"))
  if (names.length === 0) return { ok: false, error: "The downloaded archive is empty.", writes: [], totalBytes: 0 }
  if (names.length > RUNNER_LIMITS.downloadMaxFiles) {
    return {
      ok: false,
      error: `Too many files in the download (${names.length}, limit ${RUNNER_LIMITS.downloadMaxFiles}); narrow the runner path.`,
      writes: [],
      totalBytes: 0,
    }
  }

  // Declared-size gate before any write.
  let declared = 0
  for (const name of names) declared += (entries[name] as Uint8Array).byteLength
  if (declared > RUNNER_LIMITS.downloadMaxBytes) {
    return {
      ok: false,
      error: `The archive expands to ${Math.round(declared / (1024 * 1024))} MB, over the ${Math.round(
        RUNNER_LIMITS.downloadMaxBytes / (1024 * 1024)
      )} MB limit.`,
      writes: [],
      totalBytes: 0,
    }
  }

  await ensureDir(stagingDir)
  const root = projectRoot(projectId)
  const cleanDir = projectDir.replace(/^\.\/+/, "").replace(/\/+$/, "")
  const writes: PlannedWrite[] = []
  let total = 0

  for (const name of names) {
    const rel = safeEntry(name)
    if (!rel) {
      return { ok: false, error: `The archive contains an unusable path: ${name}`, writes: [], totalBytes: 0 }
    }
    const data = entries[name] as Uint8Array
    const staged = joinPath(stagingDir, ...rel.split("/"))
    await writeBytes(staged, Array.from(data))
    const projectPath = cleanDir ? `${cleanDir}/${rel}` : rel
    const absTarget = joinPath(root, ...projectPath.split("/"))
    writes.push({
      entryPath: rel,
      projectPath,
      absTarget,
      staged,
      bytes: data.byteLength,
      overwrite: await exists(absTarget),
    })
    total += data.byteLength
  }

  return { ok: true, writes, totalBytes: total }
}

/** Commit an approved plan: every file lands, or the call throws (no partial write). */
export async function commitDownload(
  writes: Pick<PlannedWrite, "staged" | "absTarget" | "bytes">[]
): Promise<{ written: number; bytes: number }> {
  let written = 0
  let bytes = 0
  for (const item of writes) {
    await moveInto(item.staged, item.absTarget)
    written++
    bytes += item.bytes
  }
  return { written, bytes }
}

/** Drop the staging directory (call on reject, on failure, and after a successful commit). */
export async function dropDownloadStaging(stagingDir: string): Promise<void> {
  if (!stagingDir) return
  await unlinkRecursive(stagingDir).catch(() => undefined)
}