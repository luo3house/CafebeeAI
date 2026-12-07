/**
 * JS facade over the NetAddrs native module: enumerates the device's network interface addresses.
 * The native side does the coarse filter only (interface up + non-loopback); the product-level
 * refinement (IPv4-only, ordering, URL building) belongs to the caller, so a display-policy change
 * never needs a native rebuild. Degrades to an empty list when the native module is absent
 * (old APK / JS-only reload).
 */
import { NativeNetAddrs } from './NativeNetAddrs'

export { NativeNetAddrs }

export interface NetAddress {
  /** Interface name as the OS reports it (e.g. "wlan0" / "ap0" / "tun0") */
  name: string
  /** Literal address, e.g. "192.168.3.183" (IPv6 addresses may carry a "%scope" suffix) */
  address: string
  /** "IPv4" | "IPv6" */
  family: string
}

function parseList(raw: unknown): NetAddress[] {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!Array.isArray(parsed)) return []
    const out: NetAddress[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const name = (item as { name?: unknown }).name
      const address = (item as { address?: unknown }).address
      const family = (item as { family?: unknown }).family
      if (typeof name !== 'string' || typeof address !== 'string') continue
      out.push({ name, address, family: typeof family === 'string' ? family : '' })
    }
    return out
  } catch {
    return []
  }
}

export async function getNetworkAddresses(): Promise<NetAddress[]> {
  if (!NativeNetAddrs) return []
  try {
    return parseList(await NativeNetAddrs.getNetworkAddresses())
  } catch {
    return []
  }
}
