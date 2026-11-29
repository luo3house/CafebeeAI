/**
 * Interactive sandbox playground page (rule 40, Debug-only surface).
 *
 * Difference from `sandbox-doc.ts`: that page is driven by RN over postMessage and produces artifacts for approval;
 * this page is driven by the HUMAN in front of the screen - a command box, a log and a preview iframe for whatever
 * dev server the container starts. Nothing here touches the Project or the approval flow, which is why it needs no
 * bridge at all: the page owns the container end to end and reports failures on its own screen.
 *
 * It shares the two hard constraints of the build page:
 * - the CSP allow-list (imported, never duplicated) is the network boundary;
 * - the loopback server serves ONE document, so opening the playground takes the sandbox slot over (the caller
 *   destroys the build container first).
 *
 * Everything is self-contained (inline style + script, no external CSS/JS) because the page is replayed by
 * `packages/react-native-sandbox-srv` as a single string, and `<` is escaped in every embedded literal so a
 * `</script>` inside the demo fixture cannot break out of the script element.
 */
import { SANDBOX_CSP } from "./sandbox-doc"

/** Minimal Vite project the "Load demo" button writes into the container (handy for testing npm + a preview). */
const DEMO_PROJECT: Record<string, string> = {
  "package.json": JSON.stringify(
    {
      name: "sandbox-playground",
      private: true,
      version: "1.0.0",
      type: "module",
      scripts: { dev: "vite", build: "vite build" },
      devDependencies: { vite: "^5.4.0" },
    },
    null,
    2
  ),
  "index.html": '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>\n',
  "src/main.js":
    'const el = document.getElementById("app")\nel.innerHTML = "<h1>WebContainer playground</h1><p>Edited and served inside the sandbox.</p>"\n',
  "vite.config.js": 'import { defineConfig } from "vite"\n\nexport default defineConfig({ server: { host: true } })\n',
}

/** JSON literal safe to embed inside an HTML <script> element. */
function jsLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

const STYLE = `
html,body{margin:0;height:100%;background:#14161a;color:#e7e9ee;font-family:ui-sans-serif,system-ui,sans-serif}
body{display:flex;flex-direction:column;height:100%}
#bar{padding:8px 12px;font-size:12px;color:#9aa3b2;background:#1b1e24;border-bottom:1px solid #262b33}
#status{color:#8fd694;font-weight:600}
#status.bad{color:#f08a8a}
#previewWrap{flex:1;min-height:0;border-bottom:1px solid #262b33;background:#fff}
#preview{width:100%;height:100%;border:0;display:block}
#log{flex:1;min-height:88px;overflow:auto;padding:8px 12px;margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word;color:#cdd3de}
#inputRow{display:flex;gap:8px;padding:8px;background:#1b1e24;border-top:1px solid #262b33}
#cmd{flex:1;min-width:0;padding:9px 10px;border-radius:6px;border:1px solid #333a45;background:#0f1115;color:#e7e9ee;
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
#cmd:focus{outline:none;border-color:#5a7fd4}
button{padding:8px 12px;border-radius:6px;border:1px solid #333a45;background:#222833;color:#e7e9ee;font-size:12px}
button:disabled{opacity:.5}
#toolbar{display:flex;flex-wrap:wrap;gap:8px;padding:0 8px 8px;background:#1b1e24}
`

/**
 * vConsole (Debug page only) - a floating inspector for this page: Log panel (page narration + container output),
 * Network panel (the esm.sh import, npm registry calls, the vite dev server), and a System panel whose UA line is
 * the fastest answer to "which Chrome does this WebView claim to be" (the cross-origin-isolation question hinges
 * on whether the COEP version sent by the loopback server is even understood).
 *
 * Loaded asynchronously and failure-tolerant on purpose: the page's own log pane is the diagnostic of record, so
 * vConsole is an inspector on top of it, never a prerequisite. A blocking <script src> would stall the whole page
 * behind one CDN round-trip - and an allow-listed CDN can still be unreachable.
 * Pinned version: a debug tool that silently changes behaviour between sessions is worse than one that is stale.
 */
const VCONSOLE_VERSION = "3.15.1"

const VCONSOLE_LOADER = `
(function () {
  var src = "https://cdn.jsdelivr.net/npm/vconsole@${VCONSOLE_VERSION}/dist/vconsole.min.js";
  var script = document.createElement("script");
  script.src = src;
  script.async = true;
  script.onload = function () {
    try {
      if (typeof window.VConsole === "function") {
        window.__vconsole = new window.VConsole({ theme: "dark" });
        console.log("vConsole ready - System panel shows the webview UA, Network shows fetches");
      }
    } catch (e) {
      console.log("vConsole init failed: " + (e && e.message ? e.message : String(e)));
    }
  };
  script.onerror = function () {
    console.log("vConsole could not be loaded from " + src + " (the page keeps working without it)");
  };
  document.head.appendChild(script);
})()
`

/**
 * The page script. TWO HARD RULES for anything added inside this template literal:
 * 1. no backtick characters, not even inside comments - a single one closes the template and becomes a parse error
 *    (`',' expected`) far from the real cause; quote identifiers with 'single quotes' instead;
 * 2. no `${` other than the two interpolations below.
 */
const PAGE_SCRIPT = `
(function () {
  "use strict";
  var DEMO = ${jsLiteral(DEMO_PROJECT)};
  var container = null;
  var busy = false;
  var dec = new TextDecoder();

  function el(id) { return document.getElementById(id); }
  function setStatus(text, bad) {
    var node = el("status");
    node.textContent = text;
    if (bad) node.className = "bad"; else node.className = "";
  }
  function append(text) {
    var log = el("log");
    var atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 32;
    log.appendChild(document.createTextNode(text));
    if (atBottom) log.scrollTop = log.scrollHeight;
  }
  // Mirror to the console so vConsole's Log panel carries the same narration as the on-page pane.
  function line(text) { append(text + "\\n"); try { console.log(text); } catch (e) {} }

  function join(dir, name) { return dir === "/" ? "/" + name : dir + "/" + name; }

  /**
   * Facts first, guesses never. crossOriginIsolated alone cannot tell "the headers never arrived" apart from
   * "this WebView refuses to isolate", and those have opposite fixes - so a same-origin self-fetch reads the
   * document's own response headers back (COOP/COEP are not in the forbidden response-header list).
   */
  async function diagnose() {
    var out = [];
    out.push("document url = " + location.href);
    var iso = false;
    try { iso = window.crossOriginIsolated === true; } catch (e) {}
    out.push("crossOriginIsolated = " + iso);
    var sab = "missing";
    try { sab = typeof SharedArrayBuffer === "function" ? "available" : "missing"; } catch (e) {}
    out.push("SharedArrayBuffer = " + sab + " (gated behind cross-origin isolation since Chrome 92, so it is a symptom, not a cause)");
    var sw = "missing";
    try { sw = navigator.serviceWorker ? "available" : "missing"; } catch (e) {}
    out.push("navigator.serviceWorker = " + sw);
    out.push("userAgent = " + navigator.userAgent);
    try {
      var res = await fetch(location.href, { cache: "no-store" });
      var coop = res.headers.get("cross-origin-opener-policy");
      var coep = res.headers.get("cross-origin-embedder-policy");
      out.push("response status = " + res.status);
      out.push("response COOP = " + (coop === null ? "(absent)" : coop));
      out.push("response COEP = " + (coep === null ? "(absent)" : coep));
    } catch (e) {
      out.push("header probe failed: " + (e && e.message ? e.message : String(e)));
    }
    return out;
  }

  async function boot() {
    // vConsole is injected asynchronously and wraps console when it installs; without a beat the diagnostics
    // below would only exist in the on-page pane and never reach its Log panel.
    await new Promise(function (resolve) { setTimeout(resolve, 500); });
    line("--- sandbox diagnostics ---");
    try {
      var facts = await diagnose();
      for (var i = 0; i < facts.length; i++) line(facts[i]);
    } catch (e) {
      line("diagnostics failed: " + (e && e.message ? e.message : String(e)));
    }
    line("---------------------------");

    try {
      if (window.crossOriginIsolated !== true) {
        setStatus("Not cross-origin isolated", true);
        line("boot failed: the page is not cross-origin isolated, so the container cannot start.");
        line("check the two response lines above: '(absent)' means the headers never reached this document (server side),");
        line("while values present alongside crossOriginIsolated = false means this WebView does not enable isolation.");
        return;
      }
      setStatus("Booting the container…");
      line("loading @webcontainer/api from esm.sh");
      var mod = await import("https://esm.sh/@webcontainer/api@1.6.1");
      container = await mod.WebContainer.boot({ coep: "credentialless", workdirName: "playground" });
      container.on("server-ready", function (port, url) {
        line("server-ready on port " + port + " -> " + url);
        el("preview").src = url;
        el("previewWrap").hidden = false;
      });
      container.on("error", function (e) {
        line("container error: " + (e && e.message ? e.message : String(e)));
      });
      setStatus("Ready");
      line("container ready, workdir = " + container.workdir);
      line("load the demo project, run 'npm install', then 'npm run dev' to get a live preview.");
    } catch (e) {
      setStatus("Container unavailable", true);
      line("boot failed: " + (e && e.message ? e.message : String(e)));
      line("this page also needs a network connection (the container runtime is fetched from its vendor CDN).");
    }
  }

  async function run(command) {
    if (!container) { line("the container is not ready yet"); return; }
    if (busy) { line("a command is still running"); return; }
    var text = String(command || "").trim();
    if (!text) return;
    busy = true;
    el("run").disabled = true;
    line("$ " + text);
    try {
      var proc = await container.spawn("jsh", ["-c", text]);
      var piped = proc.output.pipeTo(new WritableStream({
        write: function (chunk) { append(dec.decode(chunk, { stream: true })); }
      }));
      var code = await proc.exit;
      await piped.catch(function () {});
      line("");
      line("[exit " + code + "]");
    } catch (e) {
      line("failed: " + (e && e.message ? e.message : String(e)));
    } finally {
      busy = false;
      el("run").disabled = false;
    }
  }

  async function writeDemo() {
    if (!container) { line("the container is not ready yet"); return; }
    line("writing the demo project into " + container.workdir);
    var paths = Object.keys(DEMO);
    for (var i = 0; i < paths.length; i++) {
      var path = paths[i];
      var slash = path.lastIndexOf("/");
      if (slash > 0) {
        var dir = join(container.workdir, path.slice(0, slash));
        try { await container.fs.mkdir(dir, { recursive: true }); } catch (e) {}
      }
      try {
        await container.fs.writeFile(join(container.workdir, path), DEMO[path]);
      } catch (e) {
        line("could not write " + path + ": " + (e && e.message ? e.message : String(e)));
      }
    }
    line("demo ready - next: 'npm install', then 'npm run dev'");
  }

  function submit() {
    var input = el("cmd");
    var value = input.value;
    input.value = "";
    void run(value);
  }

  el("run").addEventListener("click", submit);
  el("cmd").addEventListener("keydown", function (event) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    submit();
  });
  el("demo").addEventListener("click", function () { void writeDemo(); });
  el("install").addEventListener("click", function () { void run("npm install"); });
  el("dev").addEventListener("click", function () { void run("npm run dev"); });
  el("clear").addEventListener("click", function () { el("log").textContent = ""; });

  void boot();
})()
`

/** The self-contained playground document the loopback server replays. */
export function buildPlaygroundDoc(): string {
  return (
    "<!DOCTYPE html><html><head><meta charset=\"utf-8\">" +
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">` +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<title>Sandbox playground</title>" +
    `<style>${STYLE}</style>` +
    "</head><body>" +
    "<div id=\"bar\">Sandbox playground · <span id=\"status\">Starting…</span></div>" +
    "<div id=\"previewWrap\" hidden><iframe id=\"preview\" title=\"Preview\"></iframe></div>" +
    "<div id=\"log\"></div>" +
    "<div id=\"inputRow\"><input id=\"cmd\" placeholder=\"npm run dev\" autocapitalize=\"off\" autocorrect=\"off\" spellcheck=\"false\" /><button id=\"run\">Run</button></div>" +
    "<div id=\"toolbar\">" +
    "<button id=\"demo\">Load demo</button>" +
    "<button id=\"install\">npm install</button>" +
    "<button id=\"dev\">npm run dev</button>" +
    "<button id=\"clear\">Clear</button>" +
    "</div>" +
    `<script>${VCONSOLE_LOADER}</script>` +
    `<script>${PAGE_SCRIPT}</script>` +
    "</body></html>"
  )
}