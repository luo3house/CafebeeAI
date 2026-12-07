/**
 * Static file server (single global Lighttpd instance enforced by the library):
 * one project directory served at a time, per-project preferences persisted in config.yaml (`static_fs`).
 * The serve root (doc-root replacement) is an in-memory per-project override - default is the project root,
 * narrowed only through the chooser screen; never persisted (rule 33).
 * Lifecycle is explicit-only: no cold-start restore, no background stop, survives project switching;
 * starting another project's server requires the caller to confirm stealing the slot (stop first, then start).
 * The Server instance itself is module-level (not serializable); valtio only mirrors UI state.
 */
import { proxy } from "valtio"
import StaticServer, { STATES, getActiveServerId } from "@dr.pogodin/react-native-static-server"
import { getNetworkAddresses } from "react-native-netaddrs"
import { projectRoot, projectDir, normalizeProjectRelPath } from "../core/projects"
import { statOf } from "../core/fs"
import { loadConfig, setPreferences, type StaticFsSpec } from "../core/config"

export type FsNetMode = "local" | "any"
export type FsStatus = "off" | "starting" | "running" | "stopping"

/** One row of the File Server page's address list; `name` is the interface name ("" for the loopback row). */
export type FsAddress = { name: string; url: string }

export const staticFs = proxy<{
  status: FsStatus
  projectId: string | null
  loopback: boolean
  addresses: FsAddress[]
  port: number
}>({
  status: "off",
  projectId: null,
  loopback: false,
  addresses: [],
  port: 0,
})

/**
 * Browse project files at the browser root while the Lighttpd native modules sit behind a static build.
 * `mod_dirlisting` defaults to off in this build (mod_dirlisting.c `set_defaults`: `dir_listing = 0`), so
 * project roots without an `index.html` return 403 unless `dir-listing.activate = "enable"` is added here.
 * A Project directory holds only user files (app state lives in project-meta/), so nothing is withheld.
 */
const SERVE_EXTRA_CONFIG = ['dir-listing.activate = "enable"'].join("\n")

let server: StaticServer | null = null

function resetFsState(): void {
  staticFs.status = "off"
  staticFs.projectId = null
  staticFs.loopback = false
  staticFs.addresses = []
  staticFs.port = 0
}

export function randomFsPort(): number {
  return 49152 + Math.floor(Math.random() * (65535 - 49152 + 1))
}

export function isValidFsPort(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1024 && n <= 65535
}

/**
 * Serve root override per project: in-project relative path, "" = the project root itself (the default).
 * Memory-only by decision (rule 33): a module-level valtio record keyed by projectId - it survives stop/restart
 * and project switches within one JS session, but a cold start / Metro reload resets every project to its root
 * (the server does not survive either, so nothing silently re-exposes a narrowed root; config.yaml and export
 * zips never see this value). The File Server page reads it through useSnapshot, so the picker's write lands
 * immediately after goBack().
 */
export const fsRoots = proxy<Record<string, string>>({})

/** Current serve root for a project ("" = project root). */
export function getFsRoot(projectId: string): string {
  return fsRoots[projectId] ?? ""
}

/** Set/reset the serve root; an empty or non-normalizable path resets to the project root. */
export function setFsRoot(projectId: string, rel: string): void {
  const clean = normalizeProjectRelPath(rel)
  if (!clean) delete fsRoots[projectId]
  else fsRoots[projectId] = clean
}

/** Absolute directory the server serves for this project (project root unless an override is set). */
export function resolveFsDir(projectId: string): string {
  const rel = fsRoots[projectId]
  return rel ? projectDir(projectId, rel) : projectRoot(projectId)
}

export function isFsServing(projectId: string): boolean {
  return staticFs.status === "running" && staticFs.projectId === projectId
}

let addrSeq = 0

/**
 * Rebuild the address list (running server only). "any" binds the IPv4 wildcard, so the list is the
 * device's external IPv4 addresses - one row per interface, sorted by interface name; "local" binds
 * loopback only and builds its single row directly (loopback is filtered out of the native
 * enumeration on purpose). Stale refreshes (state changed under us) drop via a sequence counter.
 */
export async function refreshFsAddresses(): Promise<void> {
  if (staticFs.status !== "running") return
  const seq = ++addrSeq
  if (staticFs.loopback) {
    staticFs.addresses = [{ name: "", url: `http://127.0.0.1:${staticFs.port}` }]
    return
  }
  const all = await getNetworkAddresses()
  if (seq !== addrSeq) return
  staticFs.addresses = all
    .filter((a) => a.family === "IPv4")
    .sort((a, b) => a.name.localeCompare(b.name) || a.address.localeCompare(b.address))
    .map((a) => ({ name: a.name, url: `http://${a.address}:${staticFs.port}` }))
}

/** Per-project preferences; a missing persisted port becomes a fresh random one (the screen pre-fills it). */
export async function loadFsPrefs(projectId: string): Promise<{ port: number; netMode: FsNetMode }> {
  const cfg = await loadConfig(projectId)
  const fsSpec = cfg.spec.static_fs
  return {
    port: isValidFsPort(fsSpec?.port) ? fsSpec.port! : randomFsPort(),
    netMode: fsSpec?.net_mode === "any" ? "any" : "local",
  }
}

export function saveFsPrefs(projectId: string, port: number, netMode: FsNetMode): void {
  if (!isValidFsPort(port)) return
  const spec: StaticFsSpec = { port, net_mode: netMode }
  setPreferences(projectId, { static_fs: spec })
}

export async function startFs(projectId: string, port: number, netMode: FsNetMode): Promise<void> {
  if (!isValidFsPort(port)) throw new Error("Invalid port: expected an integer between 1024 and 65535")
  if (server) throw new Error("Another file server is still running")
  // A previous JS context (Metro reload / fast-refresh remount) can leave the native Lighttpd active across the
  // restart while this module lost its handle. Reclaim the single native slot first (library reattach procedure).
  try {
    const orphanId = await getActiveServerId()
    if (orphanId !== null && orphanId !== undefined) {
      const orphan = new StaticServer({ id: orphanId, state: STATES.ACTIVE, fileDir: resolveFsDir(projectId) })
      await orphan.stop()
    }
  } catch {
    // best-effort: if the reattach-stop fails, the real start below surfaces the actual error
  }
  // Serve-root pre-check (rule 33): never silently fall back to the project root - the copied address
  // would then expose more than the user chose. Missing / not-a-directory keeps the server off.
  const dir = resolveFsDir(projectId)
  const st = await statOf(dir)
  if (!st || st.type !== "directory") {
    const rel = getFsRoot(projectId)
    throw new Error(
      rel
        ? `Root directory "${rel}" no longer exists. Pick another folder (or reset to the project root) and try again.`
        : "The project directory no longer exists."
    )
  }
  staticFs.status = "starting"
  staticFs.projectId = projectId
  staticFs.loopback = netMode !== "any"
  // Explicit bind address in BOTH modes (rule 33): "any" binds the IPv4 WILDCARD - every interface - which
  // is what the multi-address list promises. The library's nonLocal auto-pick resolves ONE external IP and
  // binds just that (silently falling back to 127.0.0.1 when enumeration fails), so other interfaces could
  // not connect; an explicit hostname overrides nonLocal (library README), and start()'s origin
  // ("http://0.0.0.0:<port>") is discarded - the address list is enumerated app-side (RN JS has no
  // IP enumeration API).
  const inst = new StaticServer({
    fileDir: dir,
    port,
    hostname: netMode === "any" ? "0.0.0.0" : "127.0.0.1",
    stopInBackground: false,
    extraConfig: SERVE_EXTRA_CONFIG,
  })
  inst.addStateListener((state) => {
    if (state === STATES.CRASHED && server === inst) {
      void inst.stop().catch(() => {})
      server = null
      resetFsState()
    }
  })
  try {
    await inst.start()
    server = inst
    staticFs.status = "running"
    staticFs.port = inst.port
    await refreshFsAddresses()
  } catch (err: any) {
    server = null
    resetFsState()
    const msg = String(err?.message ?? err ?? "")
    if (/address|port|bind|in use/i.test(msg)) {
      throw new Error(`Port ${port} is already in use. Pick another port (or tap Random) and try again.`)
    }
    throw new Error(msg || "Failed to start the file server")
  }
}

export async function stopFs(): Promise<void> {
  if (!server) {
    resetFsState()
    return
  }
  const inst = server
  staticFs.status = "stopping"
  try {
    await inst.stop()
  } finally {
    inst.removeAllStateListeners()
    server = null
    resetFsState()
  }
}

/** Deleting the served project silently releases the server as part of the (already confirmed) delete. */
export async function stopFsForProject(projectId: string): Promise<void> {
  if (staticFs.projectId === projectId && staticFs.status !== "off") {
    await stopFs()
  }
}
