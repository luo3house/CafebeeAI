/**
 * HTML document + page script for the build sandbox (rule 40). Pure functions, no RN dependency, en-US copy.
 *
 * The page is served by `packages/react-native-sandbox-srv` from a real loopback origin (`http://127.0.0.1:<port>`)
 * with COOP/COEP, because WebContainer requires a cross-origin-isolated SECURE context (service worker +
 * SharedArrayBuffer) and an opaque `source={{ html }}` origin can never provide one.
 *
 * Division of labour: RN owns the filesystem and the approval flow, the page owns the container. The page never
 * touches the Project directory - files arrive as chunked base64 over postMessage and built artifacts leave the
 * same way, which is why one chunk envelope serves both directions.
 *
 * Wire protocol (page -> RN, via window.ReactNativeWebView.postMessage):
 *   {t:"ready",   isolated:boolean, note?:string}
 *   {t:"stage",   stage:"boot"|"mount"|"install"|"build"|"upload", state:"start"|"done"}
 *   {t:"heartbeat"}                                  (re-arms the 120s stall watchdog)
 *   {t:"fileChunk", path, seq, total, b64}           (one built artifact, base64 slices)
 *   {t:"fileEnd",   path, bytes}
 *   {t:"done",      ok:boolean, stage?:string, error?:string, exitCode?:number, logs?:string, files?:{path,bytes}[]}
 *
 * RN -> page (via injectJavaScript, landing on window.__rn):
 *   {t:"mount",     path, seq, total, b64}
 *   {t:"mountEnd",  files:string[]}
 *   {t:"run",       script, reinstall, uploads:string[]}
 *   {t:"cancel"}
 */
import { BUILD_LIMITS } from "../core/build-limits"

export { BUILD_LIMITS }

export const BUILD_BOOT_ERROR = "The build sandbox could not start on this device"
export const BUILD_OFFLINE_ERROR = "The build sandbox needs a network connection to start"

/**
 * Network policy for the sandbox page (rule 40): the project's first sanctioned outbound surface, so it is a
 * fixed allow-list rather than "anything goes". Everything outside the package sources stays dead.
 */
export const SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://esm.sh https://*.esm.sh https://*.stackblitz.io https://stackblitz.com https://*.webcontainer.io https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src https://esm.sh https://*.esm.sh https://registry.npmjs.org https://*.npmjs.org https://*.stackblitz.io https://stackblitz.com https://*.webcontainer.io https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "frame-src 'self' blob: https://*.webcontainer.io",
  "manifest-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
].join("; ")

/**
 * The page script. Everything is inside one IIFE so a warm container serving a second build starts from the
 * same clean per-run state (`settled` / `logBuf` are reset per run).
 */
const PAGE_SCRIPT = `
var RN = window.ReactNativeWebView;
var CHUNK = ${BUILD_LIMITS.chunkBytes};
var BOOT_ERROR = ${JSON.stringify(BUILD_BOOT_ERROR)};
var BOOT_WAIT_MS = 180000;

var dec = new TextDecoder();
var container = null;
var settled = true;
var logBuf = [];
var mounted = {};
var pendingMounts = {};

function post(msg) {
  try { RN.postMessage(JSON.stringify(msg)); } catch (e) {}
}
function beat() { post({ t: "heartbeat" }); }
function stage(name, state) { post({ t: "stage", stage: name, state: state }); }
function note(line) {
  logBuf.push(String(line));
  if (logBuf.length > 4000) logBuf.splice(0, logBuf.length - 4000);
  beat();
}
function finish(msg) {
  if (settled) return;
  settled = true;
  msg.logs = logBuf.join("\\n");
  post(msg);
}
function b64(bytes) {
  var s = "";
  var CH = 0x8000;
  for (var i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}
function unb64(text) {
  var raw = atob(text);
  var out = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function assemble(path) {
  var parts = pendingMounts[path];
  if (!parts) return null;
  var total = 0;
  for (var i = 0; i < parts.length; i++) total += parts[i].length;
  var out = new Uint8Array(total);
  var at = 0;
  for (var j = 0; j < parts.length; j++) { out.set(parts[j], at); at += parts[j].length; }
  return out;
}

function workdir() {
  var dir = (container && container.workdir) || "/";
  return dir.replace(/\\/+$/, "") || "/";
}
function join(dir, name) {
  return dir === "/" ? "/" + name : dir + "/" + name;
}

/** One flat file tree from the mounted map (WebContainer merges into the workdir). */
function mountTree() {
  var tree = {};
  var keys = Object.keys(mounted);
  for (var i = 0; i < keys.length; i++) {
    var parts = keys[i].split("/");
    var node = tree;
    for (var j = 0; j < parts.length - 1; j++) {
      if (!node[parts[j]]) node[parts[j]] = { directory: {} };
      node = node[parts[j]].directory;
    }
    node[parts[parts.length - 1]] = { file: { contents: mounted[keys[i]] } };
  }
  return tree;
}

/**
 * A warm container keeps serving a running session: everything except node_modules is wiped before each mount,
 * otherwise the previous project's files stay in the tree and silently change what gets built.
 */
async function resetWorkdir() {
  var dir = workdir();
  var names = [];
  try { names = await container.fs.readdir(dir); } catch (e) { return; }
  for (var i = 0; i < names.length; i++) {
    if (names[i] === "node_modules") continue;
    try { await container.fs.rm(join(dir, names[i]), { recursive: true, force: true }); } catch (e) {}
  }
}

async function emitFile(path) {
  var data;
  try {
    data = await container.fs.readFile(join(workdir(), path));
  } catch (e) {
    note("Could not read " + path + ": " + e);
    return null;
  }
  var total = Math.max(1, Math.ceil(data.length / CHUNK));
  for (var seq = 0; seq < total; seq++) {
    var slice = data.subarray(seq * CHUNK, Math.min(data.length, (seq + 1) * CHUNK));
    post({ t: "fileChunk", path: path, seq: seq, total: total, b64: b64(slice) });
    beat();
  }
  post({ t: "fileEnd", path: path, bytes: data.length });
  return data.length;
}

/** Expand an upload request: a file stays as-is, a directory becomes every file under it (recursively). */
async function expandPath(path, into) {
  var dir = join(workdir(), path);
  var names = null;
  try { names = await container.fs.readdir(dir); } catch (e) { names = null; }
  if (!names) { into.push(path); return; }
  for (var i = 0; i < names.length; i++) {
    await expandPath(path.replace(/\\/+$/, "") + "/" + names[i], into);
  }
}

async function boot() {
  var isolated = false;
  try { isolated = window.crossOriginIsolated === true; } catch (e) {}
  var sw = false;
  try { sw = "serviceWorker" in navigator; } catch (e) {}
  // "ready" means "the page is loaded and reports isolation", NOT "the container is up": RN starts pushing the
  // mount right away, and run() waits for boot to settle before touching the container.
  post({ t: "ready", isolated: isolated, note: sw ? "" : "service workers are unavailable" });
  if (!isolated) {
    settled = false;
    finish({ ok: false, stage: "boot", error: BOOT_ERROR + ": the page is not cross-origin isolated" });
    return;
  }
  try {
    stage("boot", "start");
    var mod = await import("https://esm.sh/@webcontainer/api@1.6.1");
    container = await mod.WebContainer.boot({ coep: "credentialless", workdirName: "project" });
    stage("boot", "done");
  } catch (e) {
    settled = false;
    finish({ ok: false, stage: "boot", error: BOOT_ERROR + ": " + (e && e.message ? e.message : String(e)) });
  }
}

async function run(cfg) {
  settled = false;
  logBuf = [];
  try {
    if (!container) {
      finish({ ok: false, stage: "boot", error: BOOT_ERROR + ": the container is not running" });
      return;
    }
    stage("mount", "start");
    await resetWorkdir();
    await container.mount(mountTree());
    stage("mount", "done");
    beat();

    if (cfg.reinstall) {
      try { await container.fs.rm(join(workdir(), "node_modules"), { recursive: true, force: true }); } catch (e) {}
    }

    var needInstall = cfg.reinstall || !mounted["package.json"];
    if (!needInstall) {
      var installed = true;
      try { await container.fs.readdir(join(workdir(), "node_modules")); } catch (e) { installed = false; }
      needInstall = !installed;
    }
    if (needInstall) {
      stage("install", "start");
      var ip = await container.spawn("npm", ["install", "--no-audit", "--no-fund"]);
      var ipOut = ip.output.pipeTo(new WritableStream({ write: function (chunk) { note(dec.decode(chunk, { stream: true })); } }));
      var ic = await ip.exit;
      await ipOut.catch(function () {});
      stage("install", "done");
      if (ic !== 0) {
        finish({ ok: false, stage: "install", exitCode: ic, error: "Package installation failed (exit code " + ic + ")" });
        return;
      }
      beat();
    }

    stage("build", "start");
    var bp = await container.spawn("jsh", ["-c", cfg.script]);
    var bpOut = bp.output.pipeTo(new WritableStream({ write: function (chunk) { note(dec.decode(chunk, { stream: true })); } }));
    var code = await bp.exit;
    await bpOut.catch(function () {});
    stage("build", "done");
    beat();
    if (code !== 0) {
      finish({ ok: false, stage: "build", exitCode: code, error: "The build command failed (exit code " + code + ")" });
      return;
    }

    stage("upload", "start");
    var files = [];
    var expanded = [];
    for (var i = 0; i < cfg.uploads.length; i++) {
      await expandPath(cfg.uploads[i], expanded);
    }
    for (var k = 0; k < expanded.length; k++) {
      if (expanded[k].indexOf("node_modules/") === 0) continue;
      var bytes = await emitFile(expanded[k]);
      if (bytes !== null) files.push({ path: expanded[k], bytes: bytes });
    }
    stage("upload", "done");
    finish({ ok: true, exitCode: 0, files: files });
  } catch (e) {
    finish({ ok: false, stage: "build", error: e && e.message ? e.message : String(e) });
  }
}

window.__rn = function (msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.t === "mount") {
    if (msg.seq === 0) pendingMounts[msg.path] = [];
    if (!pendingMounts[msg.path]) pendingMounts[msg.path] = [];
    pendingMounts[msg.path][msg.seq] = unb64(msg.b64);
    beat();
    return;
  }
  if (msg.t === "mountEnd") {
    // Per-run state: the container is long-lived, the mount is not.
    mounted = {};
    for (var i = 0; i < msg.files.length; i++) {
      var data = assemble(msg.files[i]);
      if (data) mounted[msg.files[i]] = data;
      delete pendingMounts[msg.files[i]];
    }
    beat();
    return;
  }
  if (msg.t === "run") {
    // Boot may still be in flight (it starts at page load; RN can push the mount before it settles).
    var started = Date.now();
    (function wait() {
      if (container) { run(msg); return; }
      if (Date.now() - started > BOOT_WAIT_MS) {
        settled = false;
        finish({ ok: false, stage: "boot", error: BOOT_ERROR + ": the container did not start in time" });
        return;
      }
      setTimeout(wait, 250);
    })();
    return;
  }
  if (msg.t === "cancel") {
    finish({ ok: false, stage: "build", error: "user_cancelled: The user has interrupted this operation." });
  }
};

boot();
`

/** The full self-contained page the loopback server replays. */
export function buildSandboxDoc(): string {
  return (
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\">" +
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">` +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<title>Build sandbox</title></head><body>" +
    PAGE_SCRIPT +
    "</body></html>"
  )
}