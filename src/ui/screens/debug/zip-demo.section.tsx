/**
 * zip_directory demo (Debug page, rule 43): deterministic offline fixture under CacheDir/zip_demo -
 * a synthetic tree (dot file / nested dir / empty dir / a `.git` that must never enter the archive) is packed
 * with the same core the zip tool uses (`core/zip-pack`), then unpacked in memory and asserted:
 * no wrapper level, dot entries kept, `.git` and empty dirs absent, the output-file self-exclusion works,
 * both caps fail fast naming the actual numbers, and the path guard clamps/refuses. No network, no user data.
 */
import React, { useRef, useState } from "react"
import { ScrollView, StyleSheet, Text, View } from "react-native"
import { Button, useTheme } from "react-native-paper"
import ReactNativeBlobUtil from "react-native-blob-util"
import { unzipSync } from "fflate"
import { fs } from "../../../app/app.ui.theme"
import { ensureDir, joinPath, unlinkRecursive, writeText } from "../../../core/fs"
import { collectDirForZip, packDirToZip, resolveZipRelPath, ZIP_DIR_LIMITS } from "../../../core/zip-pack"

const ROOT = `${ReactNativeBlobUtil.fs.dirs.CacheDir}/zip_demo`
const TREE = `${ROOT}/tree`

interface Step {
  label: string
  ok: boolean
  detail: string
}

export function ZipDemoSection() {
  const theme = useTheme()
  const [steps, setSteps] = useState<Step[]>([])
  const [running, setRunning] = useState(false)
  const logRef = useRef<ScrollView | null>(null)

  const push = (label: string, ok: boolean, detail = "") =>
    setSteps((s) => [...s, { label, ok, detail }])

  const runDemo = async () => {
    setRunning(true)
    setSteps([])
    try {
      // reset fixture
      if (await ReactNativeBlobUtil.fs.exists(ROOT)) await unlinkRecursive(ROOT)
      await ensureDir(joinPath(TREE, ".git"))
      await ensureDir(joinPath(TREE, "sub"))
      await ensureDir(joinPath(TREE, "empty"))
      await writeText(joinPath(TREE, "readme.txt"), "zip demo\n")
      await writeText(joinPath(TREE, ".dotfile"), "dot\n")
      await writeText(joinPath(TREE, ".git/config"), "[core]\n")
      await writeText(joinPath(TREE, "sub/nested.txt"), "nested\n")
      push("Build fixture (CacheDir/zip_demo)", true, TREE)

      // layout: no wrapper level, dot entries kept, .git and empty dirs absent
      const plan = await collectDirForZip(TREE)
      const names = plan.files.map((f) => f.archivePath).sort()
      const layoutOk =
        plan.ok &&
        names.includes("readme.txt") &&
        names.includes(".dotfile") &&
        names.includes("sub/nested.txt") &&
        !names.some((n) => n.startsWith("tree/") || n.includes(".git") || n.startsWith("empty"))
      push("Pack layout (no wrapper, dot in, .git/empty out)", layoutOk, plan.ok ? names.join(", ") : String(plan.error))

      // zipSync -> unzipSync round trip keeps the same entry names
      const packed = await packDirToZip(TREE)
      const entries = packed.zip ? Object.keys(unzipSync(packed.zip)).sort() : []
      push("zipSync -> unzipSync round trip", !!packed.zip && JSON.stringify(entries) === JSON.stringify(names), entries.join(", "))

      // self-exclusion: an output file inside the tree never zips its own stale self
      await writeText(joinPath(TREE, "self.zip"), "stale\n")
      const planEx = await collectDirForZip(TREE, { excludeAbs: joinPath(TREE, "self.zip") })
      push("Output self-exclusion", planEx.ok && !planEx.files.some((f) => f.archivePath === "self.zip"))

      // caps fail fast and name the actual numbers
      const capFiles = await collectDirForZip(TREE, { limits: { maxBytes: ZIP_DIR_LIMITS.maxBytes, maxFiles: 2 } })
      push("Cap: too many files", !capFiles.ok && /over 2/.test(capFiles.error ?? ""), capFiles.error ?? "")
      const capBytes = await collectDirForZip(TREE, { limits: { maxBytes: 4, maxFiles: ZIP_DIR_LIMITS.maxFiles } })
      push("Cap: too large", !capBytes.ok && /over 4 bytes/.test(capBytes.error ?? ""), capBytes.error ?? "")

      // path guard: `..` clamps inside the root, `.git` segments are refused
      const clamped = resolveZipRelPath("/proj", "../outside")
      push("Path guard: escape clamped inside root", clamped === "/proj/outside", String(clamped))
      const reserved = resolveZipRelPath("/proj", "sub/.git")
      push("Path guard: .git refused", reserved === null, String(reserved))

      await unlinkRecursive(ROOT)
      push("Cleanup fixture", true)
    } catch (err) {
      push("Demo failed", false, String(err))
    } finally {
      setRunning(false)
    }
  }

  return (
    <View style={styles.wrap}>
      <Text style={[styles.title, { color: theme.colors.onSurface, fontSize: fs(theme, 13) }]}>
        zip_directory offline demo (CacheDir/zip_demo)
      </Text>
      <View style={styles.btnRow}>
        <Button mode="contained" compact loading={running} disabled={running} onPress={() => void runDemo()}>
          Run zip fixture
        </Button>
        <Button mode="text" compact disabled={running} onPress={() => setSteps([])}>
          Clear
        </Button>
      </View>
      <ScrollView style={styles.log} ref={logRef} onContentSizeChange={() => logRef.current?.scrollToEnd()}>
        {steps.map((s, i) => (
          <View key={i} style={styles.stepRow}>
            <Text style={{ color: s.ok ? theme.colors.tertiary : theme.colors.error, fontSize: fs(theme, 12) }}>
              {s.ok ? "[ok] " : "[--] "}
              {s.label}
            </Text>
            {s.detail ? (
              <Text style={{ color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }} numberOfLines={2}>
                {s.detail}
              </Text>
            ) : null}
          </View>
        ))}
        {!steps.length ? (
          <Text style={{ color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }}>
            {"fixture -> pack layout -> unzip round trip -> self-exclusion -> caps -> path guard"}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { padding: 12, gap: 8 },
  title: { fontWeight: "700" },
  btnRow: { flexDirection: "row", gap: 8 },
  log: { maxHeight: 260 },
  stepRow: { marginBottom: 6 },
})
