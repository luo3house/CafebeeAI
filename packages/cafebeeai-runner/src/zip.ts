/**
 * Zip encode/decode for upload and download (rule 40).
 *
 * `fflate` is pure JS and synchronous here on purpose: the caps (20 MB up / 50 MB down) bound the work, and a sync
 * call keeps the runner free of worker-thread lifecycle bugs. Both directions check the declared sizes BEFORE
 * expanding, so a zip bomb fails as `zip_bomb` instead of filling the disk.
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { unzipSync, zipSync } from "fflate"
import { RunnerError } from "./errors.js"
import { safeZipEntry } from "./paths.js"
import { LIMITS } from "./protocol.js"

export interface ExtractedArchive {
  files: number
  bytes: number
}

/**
 * Write every entry of `archive` under `targetDir`, overwriting existing files.
 *
 * Re-uploading the same `runner_path` must be idempotent: files present in the archive are replaced, files that are
 * NOT listed are left alone (the model uses `rm` to delete). That is a product decision, not an oversight.
 */
export async function extractInto(archive: Buffer, targetDir: string): Promise<ExtractedArchive> {
  if (archive.byteLength > LIMITS.uploadMaxBytes) {
    throw new RunnerError(
      "upload_too_large",
      `Upload is ${archive.byteLength} bytes, over the ${LIMITS.uploadMaxBytes}-byte limit`
    )
  }

  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(new Uint8Array(archive))
  } catch (err) {
    throw new RunnerError("bad_request", `Upload is not a readable zip archive: ${(err as Error).message}`)
  }

  const names = Object.keys(entries).filter((name) => !name.endsWith("/"))
  if (names.length > LIMITS.uploadMaxFiles) {
    throw new RunnerError(
      "upload_too_large",
      `Upload contains ${names.length} files, over the ${LIMITS.uploadMaxFiles}-file limit`
    )
  }

  // Declared-size gate: summed before any writes, so an expanding archive cannot half-fill the workspace.
  let declared = 0
  for (const name of names) declared += (entries[name] as Uint8Array).byteLength
  if (declared > LIMITS.uploadMaxBytes) {
    throw new RunnerError(
      "zip_bomb",
      `Archive expands to ${declared} bytes, over the ${LIMITS.uploadMaxBytes}-byte limit`
    )
  }

  let written = 0
  for (const name of names) {
    const rel = safeZipEntry(name)
    if (!rel) continue
    const target = join(targetDir, ...rel.split("/"))
    await mkdir(dirname(target), { recursive: true })
    const data = entries[name] as Uint8Array
    await writeFile(target, data)
    written += data.byteLength
  }
  return { files: names.length, bytes: written }
}

/**
 * Build an archive of `sourcePath`.
 *
 * Entry names are relative to `sourcePath` itself (so `dist` zips as `index.js`, `assets/logo.png`, ...), which is
 * what makes the app's `runner_path -> project_dir` mapping preserve sub-structure.
 */
export async function archiveOf(sourcePath: string): Promise<{ zip: Buffer; files: number }> {
  const info = await stat(sourcePath).catch(() => null)
  if (!info) throw new RunnerError("invalid_path", `Path does not exist in the workspace: ${sourcePath}`)

  const files: Record<string, Uint8Array> = {}
  let count = 0
  let total = 0

  const add = async (absPath: string, entryName: string) => {
    if (count >= LIMITS.downloadMaxFiles) {
      throw new RunnerError(
        "download_too_large",
        `Download would include more than ${LIMITS.downloadMaxFiles} files; narrow the path`
      )
    }
    const bytes = await readFile(absPath)
    total += bytes.byteLength
    if (total > LIMITS.downloadMaxBytes) {
      throw new RunnerError(
        "download_too_large",
        `Download exceeds the ${LIMITS.downloadMaxBytes}-byte limit at ${entryName}`
      )
    }
    files[entryName] = new Uint8Array(bytes)
    count++
  }

  const walk = async (absDir: string, prefix: string) => {
    const names = await readdir(absDir)
    for (const name of names) {
      const abs = join(absDir, name)
      const entry = prefix ? `${prefix}/${name}` : name
      const st = await stat(abs)
      if (st.isDirectory()) await walk(abs, entry)
      else if (st.isFile()) await add(abs, entry)
      // Symlinks and devices are skipped: a workspace link could point at the runner host's own files.
    }
  }

  if (info.isDirectory()) {
    await walk(sourcePath, "")
  } else {
    // A single file is zipped as its own basename, so the app's "runner_path -> project_dir" mapping keeps the
    // filename the model asked for.
    await add(sourcePath, basename(sourcePath))
  }

  if (count === 0) throw new RunnerError("bad_request", "Nothing to download at that path (no regular files)")
  return { zip: Buffer.from(zipSync(files, { level: 6 })), files: count }
}