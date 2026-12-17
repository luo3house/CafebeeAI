/**
 * Agent Mode editor ("Edit mode"): the per-tool switch list of one custom mode. 13 rows in fixed
 * READ -> WRITE -> RUNNER order (runner rows are ALWAYS visible and editable - a mode is a capability
 * policy that survives the runner feature being unused). Row = title (tool name) + subtitle (one-line
 * summary, `TOOL_SUMMARIES`) on the left, Switch on the right. A Name input row sits on top (create
 * flow arrives here directly after the picker's confirm dialog, with the current mode's switches as
 * the template - that is also the "copy a built-in" path).
 * Header right = save icon ONLY (back = discard the edits, no second confirmation - the save button is
 * the only writer). Save validates the name (trim non-empty, <= 24, unique case-insensitively) and
 * writes name + the full 13-key switch map in one store call.
 */
import React, { useCallback, useEffect, useState } from "react"
import { ScrollView, StyleSheet, Switch, Text, View } from "react-native"
import { Divider, IconButton, TextInput, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import {
  AGENT_MODE_NAME_MAX,
  ALL_TOOLS,
  TOOL_SUMMARIES,
  kAgentModeStore,
  toolClass,
  validateAgentModeName,
  type AgentModeTools,
} from "../../../core/agent-modes"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { useModalInputFocus } from "../../use-modal-input-focus"

export interface AgentModeEditParams {
  /** Present = editing an existing custom mode; absent = creating one (templateTools pre-fills the switches) */
  modeId?: string
  templateTools?: AgentModeTools
}

const CLASS_LABEL: Record<string, string> = { read: "Read", write: "Write", runner: "Runner" }

export function AgentModeEditScreen({ navigation, route }: { navigation: any; route: { params?: AgentModeEditParams } }) {
  const theme = useTheme<MD3Theme>()
  const insets = useSafeAreaInsets()
  const modeId = route.params?.modeId
  const editing = modeId ? kAgentModeStore().get(modeId) : undefined

  const [name, setName] = useState(editing?.name ?? "")
  const [tools, setTools] = useState<AgentModeTools>(() => {
    if (editing) return { ...editing.tools }
    return Object.fromEntries(ALL_TOOLS.map((t) => [t, route.params?.templateTools?.[t] === true])) as AgentModeTools
  })
  const [saving, setSaving] = useState(false)
  const nameInputRef = useModalInputFocus(true)

  const doSave = useCallback(async () => {
    const err = validateAgentModeName(name, (lower) => kAgentModeStore().nameTaken(lower, modeId))
    if (err) {
      showNotice(err, { title: "Invalid name" })
      return
    }
    setSaving(true)
    try {
      if (modeId) {
        await kAgentModeStore().rename(modeId, name)
        await kAgentModeStore().setTools(modeId, tools)
      } else {
        await kAgentModeStore().create(name, tools)
      }
      showToast("Saved")
      navigation.goBack()
    } catch (e: any) {
      showNotice(String(e?.message ?? e), { title: "Save failed" })
    } finally {
      setSaving(false)
    }
  }, [name, modeId, tools, navigation])

  useEffect(() => {
    navigation.setOptions({
      title: modeId ? "Edit mode" : "New mode",
      headerRight: () => <IconButton icon="content-save" size={22} disabled={saving} onPress={() => void doSave()} />,
    })
  }, [navigation, modeId, saving, doSave])

  // Group header appears before the first row of each class (read -> write -> runner), rows stay flat
  let lastClass = ""

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}>
      <View style={styles.nameRow}>
        <TextInput
          ref={nameInputRef}
          mode="outlined"
          dense
          label={`Name (max ${AGENT_MODE_NAME_MAX})`}
          value={name}
          onChangeText={setName}
          style={styles.nameInput}
        />
      </View>
      {ALL_TOOLS.map((tool) => {
        const cls = toolClass(tool) ?? "read"
        const showHeader = cls !== lastClass
        lastClass = cls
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
                <Text style={[styles.rowSub, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]} numberOfLines={1}>
                  {TOOL_SUMMARIES[tool] ?? ""}
                </Text>
              </View>
              <Switch
                value={tools[tool] === true}
                onValueChange={(v) => setTools((prev) => ({ ...prev, [tool]: v }))}
              />
            </View>
          </View>
        )
      })}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  nameRow: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  nameInput: {},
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
