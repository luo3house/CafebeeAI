/**
 * JS facade over the ExportDownloads native module: copy a file from the app sandbox into the device's
 * public Download directory. Android only - the caller (core/import-export.ts) degrades to the share
 * sheet elsewhere. Every helper reports a friendly error instead of throwing raw native noise.
 */
import { Platform } from 'react-native'
import { NativeExportDownloads } from './NativeExportDownloads'

export { NativeExportDownloads }

/** overwrite = replace an existing same-name entry; keepBoth = keep it and pick "name (n).ext" */
export type ExportDownloadsMode = 'overwrite' | 'keepBoth'

export interface ExportDownloadsResult {
  /** Final display name inside Download (differs from the input when keepBoth had to rename) */
  name: string
  renamed: boolean
  /** content:// (Android 10+) or file:// (Android 8/9) URI of the written entry */
  uri: string
}

export const EXPORT_DOWNLOADS_UNAVAILABLE = 'Export to Downloads is not available on this device.'

/** Is a file with this exact name already in the root of Download? Never throws (false on any problem). */
export async function downloadsHasFile(name: string): Promise<boolean> {
  if (Platform.OS !== 'android' || !NativeExportDownloads) return false
  try {
    return await NativeExportDownloads.hasFile(name)
  } catch {
    return false
  }
}

/** Copy the file into Download. Throws an en-US Error the UI can show as-is. */
export async function writeFileToDownloads(
  sourcePath: string,
  name: string,
  mime: string,
  mode: ExportDownloadsMode,
): Promise<ExportDownloadsResult> {
  if (Platform.OS !== 'android' || !NativeExportDownloads) throw new Error(EXPORT_DOWNLOADS_UNAVAILABLE)
  const raw = await NativeExportDownloads.exportFile(sourcePath, name, mime, mode)
  let parsed: any
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    throw new Error('Export to Downloads failed: unexpected response.')
  }
  const finalName = typeof parsed?.name === 'string' && parsed.name ? parsed.name : name
  return {
    name: finalName,
    renamed: Boolean(parsed?.renamed) || finalName !== name,
    uri: typeof parsed?.uri === 'string' ? parsed.uri : '',
  }
}