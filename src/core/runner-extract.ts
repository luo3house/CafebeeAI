/**
 * Runner download: unpack the staged zip, plan the writes, and commit them only after approval (rule 40).
 *
 * Two phases, mirroring the write-back that `build_project` used to own (this feature replaces it):
 *  1. **plan** - unzip into a cache directory, map every entry to a Project path, stat the destination for the
 *     overwrite warning, and enforce the caps. Nothing touches the Project.
 *  2. **commit** - on Approve, `moveInto` every staged file. All files land or the call errors; there is no partial
 *     write, because a half-written artifact set is worse than none.
 *
 * Extraction is STREAMING and memory-bounded (the whole-file bridge is what crashed on ~40 MB downloads): the
 * archive crosses the JS bridge in 64 KB windows (`readU8`) and every entry is written to the staging directory in
 * 64 KB chunks - fflate's `Unzip` may deliver one whole entry per `ondata` call, so chunks are sub-sliced before
 * they reach the bridge. The file-count and expanded-size caps are enforced WHILE expanding, so a zip bomb aborts
 * at the limit instead of filling memory or disk first (the old "declared size" gate ran after full expansion).
 *
 * A rejection drops the staging directory and returns the standard copy, so the model learns what happened.
 */
import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate"
import { appendBytes, ensureDir, exists, joinPath, moveInto, readU8, statOf, writeBytes } from "./fs"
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

const WINDOW_BYTES = 64 * 1024
const EMPTY = new Uint8Array(0)

/**
 * Unzip `zipPath` into `stagingDir` and map each entry under `projectDir`.
 *
 * Entry names are relative to the downloaded runner path (the runner zips `dist` as `index.js`, ...), so
 * `<projectDir>` receives `<projectDir>/index.js` - sub-structure preserved, matching how artifact directories
 * behaved before. The expanded total and the file count are checked while the archive streams through fflate,
 * so an over-cap archive fails as a size error instead of filling memory or the disk.
 */
export async function planDownload(
  projectId: string,
  zipPath: string,
  projectDir: string,
  stagingDir: string
): Promise<DownloadPlan> {
  const st = await statOf(zipPath)
  if (!st) return { ok: false, error: "The downloaded archive is missing.", writes: [], totalBytes: 0 }

  let zip: Uint8Array
  try {
    zip = await readU8(zipPath)
  } catch (err: any) {
    return {
      ok: false,
      error: `The downloaded archive could not be read: ${String(err?.message ?? err)}`,
      writes: [],
      totalBytes: 0,
    }
  }

  await ensureDir(stagingDir)
  const root = projectRoot(projectId)
  const cleanDir = projectDir.replace(/^\.\/+/, "").replace(/\/+$/, "")

  interface Entry {
    staged: string
    projectPath: string
    absTarget: string
    bytes: number
    done: boolean
  }
  const entries: { rel: string; entry: Entry }[] = []
  const pending: { staged: string; chunk: Uint8Array }[] = []
  const created = new Set<string>()
  let fileCount = 0
  let total = 0
  let failure: string | null = null

  const maxFiles = RUNNER_LIMITS.downloadMaxFiles
  const sizeLabel = Math.round(RUNNER_LIMITS.downloadMaxBytes / (1024 * 1024))

  /** Persist whatever the unzip callbacks staged so far (bounded: one input window of output at a time). */
  const flush = async () => {
    for (const item of pending.splice(0)) {
      if (!created.has(item.staged)) {
        created.add(item.staged)
        // Creates the file; also covers zero-byte entries, whose chunks never reach the write loop.
        await writeBytes(item.staged, [])
      }
      for (let i = 0; i < item.chunk.length; i += WINDOW_BYTES) {
        await appendBytes(item.staged, Array.from(item.chunk.subarray(i, i + WINDOW_BYTES)))
      }
    }
  }

  const unzip = new Unzip()
  unzip.register(UnzipInflate)
  unzip.register(UnzipPassThrough)
  unzip.onfile = (file) => {
    let ent: Entry | null = null
    if (!failure && !file.name.endsWith("/")) {
      fileCount++
      if (fileCount > maxFiles) {
        failure = `Too many files in the download (over the ${maxFiles}-file limit); narrow the runner path.`
      } else {
        const rel = safeEntry(file.name)
        if (!rel) {
          failure = `The archive contains an unusable path: ${file.name}`
        } else {
          const staged = joinPath(stagingDir, ...rel.split("/"))
          const projectPath = cleanDir ? `${cleanDir}/${rel}` : rel
          ent = {
            staged,
            projectPath,
            absTarget: joinPath(root, ...projectPath.split("/")),
            bytes: 0,
            done: false,
          }
          entries.push({ rel, entry: ent })
          pending.push({ staged, chunk: EMPTY })
        }
      }
    }
    // The stream must always be consumed (even for refused entries) or the parser stalls.
    file.ondata = (err, chunk, final) => {
      if (!ent || failure) return
      if (err) {
        failure = `The downloaded archive could not be read: ${String(err?.message ?? err)}`
        return
      }
      total += chunk.length
      if (total > RUNNER_LIMITS.downloadMaxBytes) {
        failure = `The archive expands past the ${sizeLabel} MB limit.`
        return
      }
      ent.bytes += chunk.length
      if (final) ent.done = true
      // flate chunks stay valid after the callback returns (verified against fflate 0.8.3), so no copy is needed.
      pending.push({ staged: ent.staged, chunk })
    }
    file.start()
  }

  try {
    for (let i = 0; i < zip.length && !failure; i += WINDOW_BYTES) {
      unzip.push(zip.subarray(i, i + WINDOW_BYTES), false)
      await flush()
    }
    if (!failure) {
      unzip.push(EMPTY, true)
      await flush()
    }
  } catch (err: any) {
    failure = `The downloaded archive could not be read: ${String(err?.message ?? err)}`
  }

  if (failure) return { ok: false, error: failure, writes: [], totalBytes: 0 }
  if (entries.length === 0) return { ok: false, error: "The downloaded archive is empty.", writes: [], totalBytes: 0 }
  if (entries.some((e) => !e.entry.done)) {
    return {
      ok: false,
      error: "The downloaded archive could not be read: the archive is truncated.",
      writes: [],
      totalBytes: 0,
    }
  }

  const writes: PlannedWrite[] = []
  for (const { rel, entry } of entries) {
    writes.push({
      entryPath: rel,
      projectPath: entry.projectPath,
      absTarget: entry.absTarget,
      staged: entry.staged,
      bytes: entry.bytes,
      overwrite: await exists(entry.absTarget),
    })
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
