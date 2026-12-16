/**
 * zip_directory demo (Debug page, rule 43): deterministic offline fixture under CacheDir/zip_demo -
 * a synthetic tree (dot file / nested dir / empty dir / a `.git` that must never enter the archive) is packed
 * with the same core the zip tool uses (`core/zip-pack`), then unpacked in memory and asserted:
 * base naming has no wrapper level, root-based subset items keep their structure, overlapping selections
 * de-duplicate, an outside-base item is refused naming both paths, both caps fail fast naming the actual
 * numbers, the output-file self-exclusion works, and the path guard clamps/refuses. No network, no user data.
 */
import React, { useRef, useState } from "react"
import { ScrollView, StyleSheet, Text, View } from "react-native"
import { Button, useTheme } from "react-native-paper"
import ReactNativeBlobUtil from "react-native-blob-util"
import { unzipSync } from "fflate"
import { fs } from "../../../app/app.ui.theme"
import { ensureDir, joinPath, unlinkRecursive, writeText } from "../../../core/fs"
import { collectSelection, packSelectionToZip, resolveZipRelPath, ZIP_DIR_LIMITS, type ZipCollectResult } from "../../../core/zip-pack"

const ROOT = `${ReactNativeBlobUtil.fs.dirs.CacheDir}/zip_demo`
const TREE = `${ROOT}/tree`

interface Step {
  label: string
  ok: boolean
  detail: string
}

const namesOf = (r: ZipCollectResult): string[] => (r.ok ? r.files.map((f) => f.archivePath).sort() : [])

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

      // base naming: no wrapper level, dot entries kept, .git and empty dirs absent
      const whole = await collectSelection({ root: ROOT, base: "tree" })
      const wholeNames = namesOf(whole)
      push(
        "Base naming: no wrapper (base=tree)",
        whole.ok &&
          wholeNames.includes("readme.txt") &&
          wholeNames.includes(".dotfile") &&
          wholeNames.includes("sub/nested.txt") &&
          !wholeNames.some((n) => n.startsWith("tree/")),
        wholeNames.join(", ")
      )
      push(".git / empty dirs excluded", whole.ok && !wholeNames.some((n) => n.includes(".git") || n.startsWith("empty")))

      // subset selection: root-based items, entry names relative to base
      const subset = await collectSelection({ root: ROOT, base: "tree", paths: ["tree/readme.txt", "tree/sub"] })
      push(
        "Subset selection (root-based items)",
        subset.ok && JSON.stringify(namesOf(subset)) === JSON.stringify(["readme.txt", "sub/nested.txt"]),
        namesOf(subset).join(", ")
      )

      // overlapping selection de-duplicates by entry name (readme counted once)
      const overlap = await collectSelection({ root: ROOT, base: "tree", paths: ["tree", "tree/readme.txt"] })
      push("Overlap de-dup (base + inner file)", overlap.ok && overlap.files.length === 3, `${overlap.files.length} files`)

      // an item outside the base is a hard error naming both paths
      const outside = await collectSelection({ root: ROOT, base: "tree/sub", paths: ["tree/readme.txt"] })
      push("Outside-base refused + named", !outside.ok && /is outside the base/.test(outside.error ?? ""), outside.error ?? "")

      // self-exclusion: an output file inside the tree never zips its own stale self
      await writeText(joinPath(TREE, "self.zip"), "stale\n")
      const excl = await collectSelection({ root: ROOT, base: "tree", excludeAbs: joinPath(TREE, "self.zip") })
      push("Output self-exclusion", excl.ok && !excl.files.some((f) => f.archivePath === "self.zip"))

      // caps fail fast and name the actual numbers
      const capFiles = await collectSelection({ root: ROOT, base: "tree", limits: { maxBytes: ZIP_DIR_LIMITS.maxBytes, maxFiles: 2 } })
      push("Cap: too many files", !capFiles.ok && /over 2/.test(capFiles.error ?? ""), capFiles.error ?? "")
      const capBytes = await collectSelection({ root: ROOT, base: "tree", limits: { maxBytes: 4, maxFiles: ZIP_DIR_LIMITS.maxFiles } })
      push("Cap: too large", !capBytes.ok && /over 4 bytes/.test(capBytes.error ?? ""), capBytes.error ?? "")

      // path guard: `..` clamps inside the root, `.git` segments are refused
      const clamped = resolveZipRelPath("/proj", "../outside")
      push("Path guard: escape clamped inside root", clamped === "/proj/outside", String(clamped))
      const reserved = resolveZipRelPath("/proj", "sub/.git")
      push("Path guard: .git refused", reserved === null, String(reserved))

      // zipSync -> unzipSync round trip keeps the same entry names
      const packed = await packSelectionToZip({ root: ROOT, base: "tree" })
      const entries = packed.zip ? Object.keys(unzipSync(packed.zip)).sort() : []
      push("zipSync -> unzipSync round trip", !!packed.zip && JSON.stringify(entries) === JSON.stringify(wholeNames), entries.join(", "))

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
            {"fixture -> base naming -> subset -> dedup -> outside-base -> caps -> path guard -> round trip"}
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
