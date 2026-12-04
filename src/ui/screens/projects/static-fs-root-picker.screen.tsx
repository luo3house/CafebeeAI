/**
 * Serve-root chooser (rule 33): browse directories inside ONE project and set the current folder as the
 * file server's document root (in-project relative path, default = the project root).
 * Transient selector, not a list page: opens at the project root and lists EVERY entry so the user can
 * preview what a folder contains - directories are tappable (enter / settable), files are rendered as
 * inert rows (muted text, no chevron, no pressable) so they read as content, not actions. No search, no
 * pull-to-refresh - walking the tree is the refresh.
 * The bottom button is the only action: "Use project root" at the root, "Set this folder as root" in a
 * subfolder; it is never disabled, writes the in-memory value immediately and goes back (no toast, no
 * confirm - the File Server page's Root row is the feedback). Backing out without Set changes nothing.
 * Breadcrumb + synthetic `.`/`..` first row follow the Files page (rule 19), including the `.git` filter
 * that listProjectFiles already applies.
 */
import React, { useCallback, useEffect, useRef, useState } from "react"
import { FlatList, ScrollView, StyleSheet, Text, View } from "react-native"
import { Button, Divider, Icon, IconButton, useTheme } from "react-native-paper"
import type { NativeStackScreenProps } from "@react-navigation/native-stack"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import type { RootStackParamList } from "../../../app/app.ui.navigator"
import { fs } from "../../../app/app.ui.theme"
import { listProjectFiles, type ProjectDirEntry } from "../../../core/projects"
import { showNotice } from "../../../state/notice"
import { setFsRoot } from "../../../state/staticfs"
import { AppPressable } from "../../components/app-pressable"

type Props = NativeStackScreenProps<RootStackParamList, "StaticFsRootPicker">

const NOOP = () => {}

export function StaticFsRootPickerScreen({ navigation, route }: Props) {
  const projectId = route.params.projectId
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const [relDir, setRelDir] = useState("")
  const [entries, setEntries] = useState<ProjectDirEntry[]>([])

  // In-flight listings must not overwrite a newer breadcrumb/folder selection (same guard as the Files page).
  const seq = useRef(0)

  useEffect(() => {
    const my = ++seq.current
    void listProjectFiles(projectId, relDir)
      .then((list) => {
        if (seq.current !== my) return
        setEntries(list)
      })
      .catch((err: any) => {
        if (seq.current !== my) return
        showNotice(String(err?.message ?? err), { title: "List failed" })
      })
  }, [projectId, relDir])

  const enterDir = (name: string) => setRelDir(relDir ? `${relDir}/${name}` : name)
  const upDir = () => setRelDir(relDir.includes("/") ? relDir.slice(0, relDir.lastIndexOf("/")) : "")

  const onSet = useCallback(() => {
    setFsRoot(projectId, relDir)
    navigation.goBack()
  }, [projectId, relDir, navigation])

  const segments = relDir ? relDir.split("/") : []
  const crumbs = (
    <>
      <Text
        style={[styles.crumbText, { color: relDir ? theme.colors.primary : theme.colors.onSurfaceVariant, fontSize: fs(theme, 13) }]}
        onPress={() => relDir && setRelDir("")}
      >
        Project root
      </Text>
      {segments.map((seg, i) => {
        const isLast = i === segments.length - 1
        return (
          <Text
            key={`${i}-${seg}`}
            style={[styles.crumbText, { color: isLast ? theme.colors.onSurface : theme.colors.primary, fontSize: fs(theme, 13) }]}
            numberOfLines={1}
            onPress={() => !isLast && setRelDir(segments.slice(0, i + 1).join("/"))}
          >
            {` / ${seg}`}
          </Text>
        )
      })}
    </>
  )

  return (
    <View style={styles.screen}>
      <View style={[styles.breadcrumb, { backgroundColor: theme.colors.surfaceVariant }]}>
        <IconButton icon="arrow-up" size={18} style={styles.crumbBtn} disabled={!relDir} onPress={upDir} />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1 }} contentContainerStyle={styles.crumbRow}>
          {crumbs}
        </ScrollView>
        <IconButton icon="folder-home-outline" size={18} style={styles.crumbBtn} disabled={!relDir} onPress={() => setRelDir("")} />
      </View>

      <FlatList
        data={entries}
        keyExtractor={(d) => d.path}
        contentContainerStyle={{ padding: 10, paddingBottom: 12 }}
        // Synthetic first element (rule 19): `.` at the project root (tap = no-op), `..` below it (go up one level).
        ListHeaderComponent={
          relDir || entries.length > 0 ? (
            <AppPressable onPress={relDir ? upDir : NOOP}>
              <Divider />
              <View style={styles.rowContent}>
                <View style={styles.iconBox}>
                  <Icon source="arrow-left" size={18} color={theme.colors.onSurfaceVariant} />
                </View>
                <Text style={[styles.monoName, { flex: 1, fontSize: fs(theme, 14), color: theme.colors.onSurface }]} numberOfLines={1}>
                  {relDir ? ".." : "."}
                </Text>
              </View>
            </AppPressable>
          ) : null
        }
        // Directories are navigation targets and settable candidates; files are inert preview rows.
        renderItem={({ item }) =>
          item.isDirectory ? (
            <AppPressable onPress={() => enterDir(item.name)}>
              {/* divider as the row's top border, vertical padding inside the row (rule 19 row density) */}
              <Divider />
              <View style={styles.rowContent}>
                <View style={styles.iconBox}>
                  <Icon source="folder-outline" size={18} color={theme.colors.onSurfaceVariant} />
                </View>
                <Text style={{ flex: 1, fontSize: fs(theme, 14), color: theme.colors.onSurface }} numberOfLines={1}>
                  {item.name}
                </Text>
                <Icon source="chevron-right" size={18} color={theme.colors.onSurfaceVariant} />
              </View>
            </AppPressable>
          ) : (
            // Not pressable: muted text + no chevron signal "content, not an action".
            <View>
              <Divider />
              <View style={styles.rowContent}>
                <View style={styles.iconBox}>
                  <Icon source="file-outline" size={18} color={theme.colors.onSurfaceVariant} />
                </View>
                <Text style={{ flex: 1, fontSize: fs(theme, 14), color: theme.colors.onSurfaceVariant }} numberOfLines={1}>
                  {item.name}
                </Text>
              </View>
            </View>
          )
        }
        ListEmptyComponent={null}
      />

      {/* Single primary action, fixed at the bottom; never disabled (writing the same value again is harmless) */}
      <View style={[styles.footer, { borderTopColor: theme.colors.outlineVariant, paddingBottom: 12 + insets.bottom }]}>
        <Button mode="contained" onPress={onSet} style={styles.setBtn}>
          {relDir ? "Set this folder as root" : "Use project root"}
        </Button>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  breadcrumb: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  crumbRow: { flexDirection: "row", alignItems: "center" },
  crumbBtn: { margin: 0, padding: 6 },
  crumbText: { fontSize: 13 },
  rowContent: { flexDirection: "row", alignItems: "center", paddingVertical: 12 },
  iconBox: { padding: 6, alignItems: "center", justifyContent: "center" },
  monoName: { fontFamily: "monospace" },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingTop: 12 },
  setBtn: { borderRadius: 20 },
})
