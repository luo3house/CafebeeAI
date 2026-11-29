/**
 * Debug harness for the build sandbox (rule 40). Writes a minimal Vite project into the cache, mounts it into a
 * fresh container, installs, builds and reports the four phases with their own timings.
 *
 * It deliberately bypasses the model AND the toolflow approval bridge: the point is to answer "does boot /
 * install / build / upload work on this device, and how long does each take", not to exercise the chat flow.
 * Artifacts are staged in the cache and discarded, so no Project is touched and no approval is needed.
 */
import React, { useState } from "react"
import { StyleSheet, Text, View } from "react-native"
import { useNavigation } from "@react-navigation/native"
import type { NativeStackNavigationProp } from "@react-navigation/native-stack"
import { useTheme } from "react-native-paper"
import ReactNativeBlobUtil from "react-native-blob-util"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import { TagButton } from "../../components/tag-button"
import { joinPath, ensureDir, writeText, statOf, unlinkRecursive, exists } from "../../../core/fs"
import { dropStaging } from "../../../core/build-sandbox"
import { requestBuild } from "../../../state/buildflow"
import { showToast } from "../../../state/toast"
import type { RootStackParamList } from "../../../app/app.ui.navigator"

type Row = { stage: string; ok: boolean; ms: number; detail: string }

const FIXTURE: Record<string, string> = {
  "package.json": JSON.stringify(
    {
      name: "sandbox-demo",
      private: true,
      version: "1.0.0",
      type: "module",
      scripts: { build: "vite build" },
      devDependencies: { vite: "^5.4.0" },
    },
    null,
    2
  ),
  "index.html": '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>\n',
  "src/main.js": 'const el = document.getElementById("app")\nel.textContent = "Hello from the build sandbox"\n',
  "vite.config.js": [
    'import { defineConfig } from "vite"',
    "",
    "export default defineConfig({",
    "  build: {",
    '    outDir: "dist",',
    '    lib: { entry: "src/main.js", formats: ["iife"], name: "SandboxDemo", fileName: "sandbox-demo" },',
    "  },",
    "})",
    "",
  ].join("\n"),
}

async function writeFixture(): Promise<string> {
  const root = joinPath(ReactNativeBlobUtil.fs.dirs.CacheDir, "build_demo")
  if (await exists(root)) await unlinkRecursive(root).catch(() => {})
  for (const [rel, content] of Object.entries(FIXTURE)) {
    const abs = joinPath(root, rel)
    const parent = abs.slice(0, abs.lastIndexOf("/"))
    await ensureDir(parent)
    await writeText(abs, content)
  }
  const st = await statOf(joinPath(root, "package.json"))
  if (!st) throw new Error("Could not write the demo fixture")
  return root
}

export function BuildDemoSection() {
  const theme = useTheme<MD3Theme>()
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>()
  const [rows, setRows] = useState<Row[]>([])
  const [busy, setBusy] = useState(false)

  const run = async () => {
    if (busy) return
    setBusy(true)
    setRows([])
    const out: Row[] = []
    const mark = (stage: string, startedAt: number, ok: boolean, detail: string) => {
      out.push({ stage, ok, ms: Date.now() - startedAt, detail })
      setRows([...out])
    }
    try {
      const t0 = Date.now()
      const root = await writeFixture()
      mark("fixture", t0, true, root)

      const t1 = Date.now()
      const outcome = await requestBuild(
        `debug_build_${Date.now()}`,
        { projectId: "", script: "npm run build", reinstall: false, uploads: ["dist"], sourceDir: root },
        undefined
      )
      // requestBuild staged the artifacts itself; this harness only reports them, so drop its staging at once.
      if (outcome.stagingDir) await dropStaging(outcome.stagingDir)
      const stage = outcome.stage ?? (outcome.ok ? "upload" : "boot")
      mark(stage, t1, outcome.ok, outcome.ok ? `${outcome.files?.length ?? 0} artifact(s)` : String(outcome.error ?? "failed"))
      if (!outcome.ok) {
        const log = String(outcome.logs ?? "").trim().split("\n").slice(-6).join("\n")
        if (log) out.push({ stage: "logs", ok: false, ms: 0, detail: log })
        setRows([...out])
        showToast("Build failed")
        return
      }
      const files = outcome.files ?? []
      if (files.length === 0) {
        mark("upload", Date.now(), false, "no artifacts were produced at dist/")
        showToast("No artifacts")
        return
      }
      mark("upload", Date.now(), true, files.map((f) => `${f.sandboxPath} (${f.bytes} B)`).join(", "))
      showToast("Build sandbox OK")
    } catch (err: any) {
      mark("error", Date.now(), false, String(err?.message ?? err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={styles.wrap}>
      <Text style={[styles.title, { color: theme.colors.onSurface, fontSize: fs(theme, 14) }]}>Build sandbox</Text>
      <Text style={[styles.hint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
        Mounts a minimal Vite project from the cache, installs and builds it in the container, then reports each phase. Nothing is written to a Project.
      </Text>
      <View style={styles.row}>
        <TagButton label={busy ? "Building…" : "Run build demo"} onPress={() => void run()} />
        <TagButton label="Open sandbox playground" tone="neutral" onPress={() => navigation.navigate("SandboxPlayground")} />
      </View>
      <Text style={[styles.hint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
        The playground opens a visible WebContainer where you can type commands and preview a dev server. There is one sandbox slot, so opening it cancels a
        running build and discards the installed node_modules.
      </Text>
      {rows.map((r, i) => (
        <Text
          key={`${r.stage}-${i}`}
          style={[styles.line, { color: r.ok ? theme.colors.onSurfaceVariant : theme.colors.error, fontSize: fs(theme, 12) }]}
          numberOfLines={3}
        >
          {r.ok ? "ok" : "fail"} · {r.stage} · {r.ms}ms · {r.detail}
        </Text>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: 6, marginBottom: 12 },
  title: { fontWeight: "700" },
  hint: { lineHeight: 16 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  line: { lineHeight: 16 },
})