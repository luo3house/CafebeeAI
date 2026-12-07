import type { TurboModule } from 'react-native'
import { TurboModuleRegistry } from 'react-native'

export interface Spec extends TurboModule {
  /** true when a file with exactly this display name sits in the ROOT of the public Download directory */
  hasFile(name: string): Promise<boolean>

  /**
   * Copy `sourcePath` into the public Download directory.
   * `mode`: "overwrite" replaces an existing entry with the same name, "keepBoth" picks the first free "name (n).ext".
   * Resolves JSON: { name, renamed, uri } - `name` is the final display name, `renamed` is true when it differs.
   */
  exportFile(sourcePath: string, name: string, mime: string, mode: string): Promise<string>
}

/**
 * `get` (not getEnforcing) on purpose: a JS-only reload against an APK built before this module existed
 * boots normally and the export helper reports "not available" instead of crashing at startup.
 */
export const NativeExportDownloads = TurboModuleRegistry.get<Spec>('ExportDownloads')