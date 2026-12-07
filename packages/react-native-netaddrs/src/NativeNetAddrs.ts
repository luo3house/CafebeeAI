import type { TurboModule } from 'react-native'
import { TurboModuleRegistry } from 'react-native'

export interface Spec extends TurboModule {
  /** Resolves a JSON array [{ name, address, family }] with family "IPv4" | "IPv6" - complex payloads are JSON strings in this repo's native modules */
  getNetworkAddresses(): Promise<string>
}

/**
 * `get` (not getEnforcing) on purpose: a JS-only reload against an APK built before this module existed
 * boots normally and the address list degrades to empty instead of crashing at startup.
 */
export const NativeNetAddrs = TurboModuleRegistry.get<Spec>('NetAddrs')
