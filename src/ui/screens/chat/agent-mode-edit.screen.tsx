/**
 * Agent Mode editor ("Approve tools"): the per-tool switch list of one custom mode. 13 rows in fixed
 * READ -> WRITE -> RUNNER order (runner rows are ALWAYS visible and editable - a mode is a capability
 * policy that survives the runner feature being unused). Row = title (tool name) + subtitle (one-line
 * summary, `TOOL_SUMMARIES`) on the left, Paper Switch on the right.
 * The NAME is not edited here: create arrives with a name from the picker's name dialog (`route.params.name`)
 * and rename lives in the picker's row menu, so this page has exactly one job (the 13 switches) and one
 * writer (the header save icon). Back = discard the edits, no second confirmation.
 * Each row is one AppPressable and the Switch is a presentational dot (`pointerEvents:"none"`, the
 * option-row convention) - tapping anywhere on the row flips the tool, never only the switch.
 * The Switch is Paper's (theme-aware); the bare react-native Switch ignores the Paper theme and rendered in
 * the platform accent color.
 */
import React, { useCallback, useEffect, useState } from "react"
import { ScrollView, StyleSheet, Text, View } from "react-native"
import { Divider, IconButton, Switch, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import {
  ALL_TOOLS,
  TOOL_SUMMARIES,
  kAgentModeStore,
  toolClass,
  type AgentModeTools,
} from "../../../core/agent-modes"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { AppPressable } from "../../components/app-pressable"

export interface AgentModeEditParams {
  /** Present = editing an existing custom mode; absent = creating one (its name comes from the picker dialog) */
  modeId?: string
  /** Create flow only: the name confirmed in the picker's name dialog */
  name?: string
  /** Create flow only: pre-fills the switches (the current mode's map = "copy this mode") */
  templateTools?: AgentModeTools
}

const CLASS_LABEL: Record<string, string> = { read: "Read", write: "Write", runner: "Runner" }

export function AgentModeEditScreen({ navigation, route }: { navigation: any; route: { params?: AgentModeEditParams } }) {
  const theme = useTheme<MD3Theme>()
  const insets = useSafeAreaInsets()
  const modeId = route.params?.modeId
  const editing = modeId ? kAgentModeStore().get(modeId) : undefined

  const [tools, setTools] = useState<AgentModeTools>(() => {
    if (editing) return { ...editing.tools }
    return Object.fromEntries(ALL_TOOLS.map((t) => [t, route.params?.templateTools?.[t] === true])) as AgentModeTools
  })
  const [saving, setSaving] = useState(false)

  const doSave = useCallback(async () => {
    setSaving(true)
    try {
      if (modeId) {
        await kAgentModeStore().setTools(modeId, tools)
      } else {
        const name = route.params?.name ?? ""
        await kAgentModeStore().create(name, tools)
      }
      showToast("Saved")
      navigation.goBack()
    } catch (e: any) {
      showNotice(String(e?.message ?? e), { title: "Save failed" })
    } finally {
      setSaving(false)
    }
  }, [modeId, route, tools, navigation])

  // Header title: editing shows WHICH mode is open (the picker's rename dialog owns the name itself);
  // create has no name of its own beyond the dialog's.
  const headerTitle = editing?.name ?? "New mode"

  useEffect(() => {
    navigation.setOptions({
      title: headerTitle,
      headerRight: () => <IconButton icon="content-save" size={22} disabled={saving} onPress={() => void doSave()} />,
    })
  }, [navigation, headerTitle, saving, doSave])

  // Group header appears before the first row of each class (read -> write -> runner), rows stay flat
  let lastClass = ""

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}>
      {ALL_TOOLS.map((tool) => {
        const cls = toolClass(tool) ?? "read"
        const showHeader = cls !== lastClass
        lastClass = cls
        const on = tools[tool] === true
        return (
          <View key={tool}>
            {showHeader ? (
              <Text style={[styles.classHeader, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
                {CLASS_LABEL[cls]}
              </Text>
            ) : null}
            <Divider />
            <AppPressable
              accessibilityRole="switch"
              accessibilityState={{ checked: on }}
              onPress={() => setTools((prev) => ({ ...prev, [tool]: !on }))}
            >
              <View style={styles.row}>
                <View style={styles.rowText}>
                  <Text style={[styles.rowTitle, { color: theme.colors.onSurface, fontSize: fs(theme, 15) }]} numberOfLines={1}>
                    {tool}
                  </Text>
                  <Text style={[styles.rowSub, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]} numberOfLines={1}>
                    {TOOL_SUMMARIES[tool] ?? ""}
                  </Text>
                </View>
                <View pointerEvents="none">
                  <Switch value={on} />
                </View>
              </View>
            </AppPressable>
          </View>
        )
      })}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  classHeader: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 4,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    minHeight: 56,
  },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { fontWeight: "600" },
  rowSub: {},
})