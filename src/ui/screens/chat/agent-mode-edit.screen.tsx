/**
 * Agent Mode editor ("Approve tools"): the per-tool permission list of one custom mode. 13 rows in fixed
 * READ -> WRITE -> RUNNER order (runner rows are ALWAYS visible and editable - a mode is a capability
 * policy that survives the runner feature being unused). Row = title (tool name) + subtitle (one-line
 * summary, `TOOL_SUMMARIES`) on the left, an inline three-segment permission control on the right.
 *
 * The control is a pill SEGMENT GROUP, not a Switch (breaking change, 2026-11-28): permission is tri-state
 * (deny / ask / approve), so a boolean toggle cannot express it. Segments carry ICONS ONLY - Paper `Icon`
 * (MaterialCommunityIcons), never emoji - because three word labels do not fit beside `runner_download`.
 * The group has ONE outer radius with plain 1px separators between segments (no per-segment rounding).
 *
 * The NAME is not edited here: create arrives with a name from the picker's name dialog (`route.params.name`)
 * and rename lives in the picker's row menu, so this page has exactly one job (the 13 permissions) and one
 * writer (the header save icon). Back = discard the edits, no second confirmation.
 */
import React, { useCallback, useEffect, useState } from "react"
import { ScrollView, StyleSheet, Text, View } from "react-native"
import { Divider, Icon, IconButton, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import {
  ALL_TOOLS,
  TOOL_SUMMARIES,
  kAgentModeStore,
  normalizeTools,
  toolClass,
  type AgentModePermission,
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
  /** Create flow only: pre-fills the permissions (the current mode's map = "copy this mode") */
  templateTools?: Record<string, string>
}

const CLASS_LABEL: Record<string, string> = { read: "Read", write: "Write", runner: "Runner" }

/** Icon + accessible label per permission. Icons shorten the control; the label is what a reader announces. */
const PERMISSION_OPTIONS: readonly { value: AgentModePermission; icon: string; label: string }[] = [
  { value: "deny", icon: "close", label: "Deny" },
  { value: "ask", icon: "help", label: "Ask" },
  { value: "approve", icon: "check", label: "Approve" },
]

export function AgentModeEditScreen({ navigation, route }: { navigation: any; route: { params?: AgentModeEditParams } }) {
  const theme = useTheme<MD3Theme>()
  const insets = useSafeAreaInsets()
  const modeId = route.params?.modeId
  const editing = modeId ? kAgentModeStore().get(modeId) : undefined

  const [tools, setTools] = useState<AgentModeTools>(() => {
    if (editing) return { ...editing.tools }
    // normalizeTools also migrates a legacy boolean template, so the create path is shape-safe
    return normalizeTools(route.params?.templateTools)
  })
  const [saving, setSaving] = useState(false)

  const setPermission = (tool: string, value: AgentModePermission) => {
    setTools((prev) => ({ ...prev, [tool]: value }))
  }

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
        const current = tools[tool] ?? "ask"
        return (
          <View key={tool}>
            {showHeader ? (
              <Text style={[styles.classHeader, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
                {CLASS_LABEL[cls]}
              </Text>
            ) : null}
            <Divider />
            <View style={styles.row}>
              <View style={styles.rowText}>
                <Text style={[styles.rowTitle, { color: theme.colors.onSurface, fontSize: fs(theme, 15) }]} numberOfLines={1}>
                  {tool}
                </Text>
                <Text style={[styles.rowSub, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]} numberOfLines={2}>
                  {TOOL_SUMMARIES[tool] ?? ""}
                </Text>
              </View>
              {/* Pill segment group: one outer radius + plain separators, icons only */}
              <View style={[styles.segGroup, { borderColor: theme.colors.outlineVariant }]}>
                {PERMISSION_OPTIONS.map((opt, i) => {
                  const active = current === opt.value
                  return (
                    <AppPressable
                      key={opt.value}
                      accessibilityRole="button"
                      accessibilityLabel={`${opt.label}: ${tool}`}
                      accessibilityState={{ selected: active }}
                      style={[
                        styles.seg,
                        i > 0 && { borderLeftWidth: 1, borderLeftColor: theme.colors.outlineVariant },
                        active && { backgroundColor: theme.colors.secondaryContainer },
                      ]}
                      pressedStyle={styles.segPressed}
                      onPress={() => setPermission(tool, opt.value)}
                    >
                      <View style={styles.segInner}>
                        <Icon
                          source={opt.icon}
                          size={16}
                          color={active ? theme.colors.onSecondaryContainer : theme.colors.onSurfaceVariant}
                        />
                      </View>
                    </AppPressable>
                  )
                })}
              </View>
            </View>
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
  segGroup: {
    flexDirection: "row",
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  seg: { width: 34 },
  segPressed: { opacity: 0.6 },
  segInner: {
    height: 30,
    alignItems: "center",
    justifyContent: "center",
  },
})