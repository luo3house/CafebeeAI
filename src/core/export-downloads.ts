/**
 * "Export to Downloads": copy a Project file into the device's public Download directory.
 *
 * Android: `MediaStore.Downloads` on 10+ (no permission, no dialog) and a plain file copy on 8/9
 * (needs WRITE_EXTERNAL_STORAGE, requested here on first use - the manifest caps it at maxSdkVersion 28).
 * Name conflicts are never resolved silently: `probeDownloadsConflict` lets the caller ask
 * (overwrite / keep both / cancel) before anything is written.
 * iOS has no public Download directory, so the same menu item degrades to the system share sheet
 * (save to Files / another app) - the established "export" path on that platform.
 */
import { PermissionsAndroid, Platform } from "react-native"
import { downloadsHasFile, writeFileToDownloads, type ExportDownloadsMode } from "react-native-export-downloads"
import { statOf } from "./fs"
import { mimeForFile } from "./paths"
import { shareFileForSaving } from "./import-export"

/** Same ceiling as "Open with..." - a copy-cost / storage-headroom guard, not a content judgement. */
export const MAX_EXPORT_BYTES = 512 * 1024 * 1024
export const EXPORT_TOO_LARGE_MESSAGE = "File too large to export (over 512 MB)"

export type ExportConflictMode = ExportDownloadsMode

export interface ExportResult {
  /** Final name in Download (differs from the input when "keep both" had to rename) */
  name: string
  renamed: boolean
}

const STORAGE_PERMISSION_DENIED =
  "Storage permission is required to export to Downloads."

/** Android 8/9 only: writing into the public Download folder is a plain file copy there. */
async function ensureLegacyStoragePermission(): Promise<void> {
  if (Platform.OS !== "android") return
  if (Number(Platform.Version) >= 29) return
  const granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE)
  if (granted) return
  const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE)
  if (result !== PermissionsAndroid.RESULTS.GRANTED) throw new Error(STORAGE_PERMISSION_DENIED)
}

/** Cheap up-front gate so an oversized file never starts a copy. */
export async function assertExportableSize(path: string): Promise<void> {
  const stat = await statOf(path)
  if (!stat) throw new Error("The file no longer exists.")
  if (Number(stat.size) > MAX_EXPORT_BYTES) throw new Error(EXPORT_TOO_LARGE_MESSAGE)
}

/** Is a file with this exact name already in the root of Download? (always false on iOS) */
export async function probeDownloadsConflict(name: string): Promise<boolean> {
  if (Platform.OS !== "android") return false
  // Android 8/9: the existence probe needs the same legacy permission as the copy (File.exists() on the
  // shared Download folder is unreliable without it) - asking here keeps the conflict dialog honest.
  await ensureLegacyStoragePermission()
  return downloadsHasFile(name)
}

/**
 * Write the file into Download. Throws an en-US Error the UI shows as-is.
 * `mode: "overwrite"` replaces a same-name entry; `"keepBoth"` keeps it and picks the first free "name (n).ext".
 */
export async function exportFileToDownloads(
  name: string,
  path: string,
  mode: ExportConflictMode,
): Promise<ExportResult> {
  await assertExportableSize(path)
  if (Platform.OS !== "android") {
    // No public Download directory on iOS: the share sheet is the export path (nothing is overwritten there).
    await shareFileForSaving(name, path)
    return { name, renamed: false }
  }
  await ensureLegacyStoragePermission()
  const written = await writeFileToDownloads(path, name, mimeForFile(name), mode)
  return { name: written.name, renamed: written.renamed }
}