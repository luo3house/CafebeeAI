/**
 * Agent Mode picker + management (the "tool mode" switcher): ONE page serves both entry points.
 * - From the chat input-bar roundel (`bindTo` = { projectId, convId }): the conversation's mode is highlighted
 *   and tapping a row rebinds THIS conversation (sticky write like the model binding; affects only the next
 *   tool calls, never interrupts a running turn) + remembers it as the app's last-used mode.
 * - From Settings ("Agent Mode" row, no bindTo): the last-used (new-conversation default) mode is highlighted
 *   and tapping a row rewrites that default. Both entries highlight and switch through the same list.
 * Rows: built-ins pinned first (Untrusted/Read/Edit/All - immutable, no pencil/trash), then custom modes
 * localeCompare. Custom rows carry a pencil (-> Edit mode page) and a trash (ConfirmDialog; deleting the
 * currently-highlighted mode falls the selection back to Read). Header [+] first shows a confirm dialog,
 * then opens the Edit page with the CURRENT mode's switches as the template and an inline Name row.
 * Header also carries the rule-38 transfer icons (export-variant / file-import) for `v1/agentmode`.
 * Selected row = full-row `secondaryContainer` pill + `onSecondaryContainer` text (rule 18 vocabulary);
 * selection text never uses `primary`.
 */
import React, { useCallback, useState } from "react"
import { ScrollView, StyleSheet, Text, View } from "react-native"
import { Divider, IconButton, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useFocusEffect } from "@react-navigation/native"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import {
  kAgentModeStore,
  saveLastUsedAgentModeId,
  toolClass,
  type AgentMode,
} from "../../../core/agent-modes"
import { updateConversationMeta } from "../../../state/chat"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { useYamlTransfer } from "../../components/yaml-transfer"
import { KIND_AGENT_MODE } from "../../../core/transfer"
import { AppPressable } from "../../components/app-pressable"
import { ConfirmDialog } from "../../components/confirm-dialog"

export interface AgentModePickerParams {
  /** Present = chat entry: tapping a row rebinds this conversation. Absent = Settings entry: rewrites the default. */
  bindTo?: { projectId: string; convId: string }
  /** Effective mode id currently in force (highlight source) */
  currentId: string
}

/** Class letter shown in the row's roundel (U/R/E/A for built-ins, first letter for customs) */
function modeInitial(mode: AgentMode): string {
  return Array.from(mode.name.trim())[0]?.toUpperCase() ?? "?"
}

export function AgentModePickerScreen({ navigation, route }: { navigation: any; route: { params?: AgentModePickerParams } }) {
  const theme = useTheme<MD3Theme>()
  const insets = useSafeAreaInsets()
  const bindTo = route.params?.bindTo
  const [modes, setModes] = useState<AgentMode[]>([])
  const [currentId, setCurrentId] = useState(route.params?.currentId ?? "")
  const [confirmCreate, setConfirmCreate] = useState(false)
  const [deleting, setDeleting] = useState<AgentMode | null>(null)

  const refresh = useCallback(() => {
    setModes(kAgentModeStore().list())
    if (!route.params?.currentId) setCurrentId(kAgentModeStore().effectiveId(null))
    // route.params.currentId is fixed per mount (the binding at open time); re-reads only refill the list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useFocusEffect(refresh)

  const transfer = useYamlTransfer({
    navigation,
    accepted: [KIND_AGENT_MODE],
    filePrefix: "agent-modes",
    noun: "agent modes",
    withSecrets: false,
    onApplied: refresh,
    exportDescription:
      "Writes one v1/agentmode document per custom mode (name + per-tool switches). Built-in modes are never exported; this kind carries no secrets.",
    importDescription:
      "Import v1/agentmode documents: pick an existing .yaml file, or enter the text to review it before applying. A mode whose name collides with a different entry is skipped and reported; unknown tool keys are ignored (those tools then require approval).",
  })

  React.useEffect(() => {
    navigation.setOptions({
      title: "Agent Mode",
      headerRight: () => (
        <View style={styles.headerActions}>
          <IconButton icon="export-variant" size={20} onPress={transfer.openExport} />
          <IconButton icon="file-import" size={20} onPress={transfer.openImport} />
          <IconButton icon="plus" size={22} onPress={() => setConfirmCreate(true)} />
        </View>
      ),
    })
  }, [navigation, transfer])

  const switchTo = async (mode: AgentMode) => {
    setCurrentId(mode.id)
    try {
      await saveLastUsedAgentModeId(mode.id)
      if (bindTo) await updateConversationMeta(bindTo.projectId, bindTo.convId, { agentModeId: mode.id })
      navigation.goBack()
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Update failed" })
    }
  }

  const doDelete = async () => {
    const target = deleting
    setDeleting(null)
    if (!target) return
    try {
      await kAgentModeStore().remove(target.id)
      if (currentId === target.id) {
        setCurrentId(kAgentModeStore().effectiveId(null)) // deleted the active mode -> Read
        await saveLastUsedAgentModeId(kAgentModeStore().effectiveId(null))
      }
      refresh()
      showToast("Mode deleted")
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Delete failed" })
    }
  }

  const openCreate = () => {
    setConfirmCreate(false)
    const template = kAgentModeStore().get(currentId) ?? kAgentModeStore().get(kAgentModeStore().effectiveId(null))
    navigation.navigate("AgentModeEdit", { templateTools: template?.tools })
  }

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <ScrollView contentContainerStyle={styles.list}>
        {modes.map((mode) => {
          const selected = mode.id === currentId
          const cls = Object.entries(mode.tools)
            .filter(([, on]) => on)
            .map(([name]) => toolClass(name)?.[0]?.toUpperCase() ?? "?")
            .join("")
          return (
            <View key={mode.id}>
              <View style={styles.rowWrap}>
                <AppPressable onPress={() => void switchTo(mode)} pressedStyle={styles.rowPressed}>
                  <View style={[styles.row, selected && { backgroundColor: theme.colors.secondaryContainer }]}>
                    <View style={[styles.roundel, { borderColor: theme.colors.primary }]}>
                      <Text style={[styles.roundelText, { color: theme.colors.primary, fontSize: fs(theme, 13) }]}>
                        {modeInitial(mode)}
                      </Text>
                    </View>
                    <View style={styles.rowText}>
                      <Text
                        style={[
                          styles.rowTitle,
                          { color: selected ? theme.colors.onSecondaryContainer : theme.colors.onSurface, fontSize: fs(theme, 15) },
                        ]}
                        numberOfLines={1}
                      >
                        {mode.name}
                      </Text>
                      <Text
                        style={[
                          styles.rowSub,
                          { color: selected ? theme.colors.onSecondaryContainer : theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) },
                        ]}
                        numberOfLines={1}
                      >
                        {mode.builtin ? "Built-in" : "Custom"} · auto-approves {cls || "none"}
                      </Text>
                    </View>
                  </View>
                </AppPressable>
                {!mode.builtin ? (
                  <View style={styles.rowActions}>
                    <IconButton
                      icon="pencil-outline"
                      size={18}
                      onPress={() => navigation.navigate("AgentModeEdit", { modeId: mode.id })}
                    />
                    <IconButton icon="trash-can-outline" size={18} onPress={() => setDeleting(mode)} />
                  </View>
                ) : null}
              </View>
              <Divider />
            </View>
          )
        })}
      </ScrollView>
      {transfer.dialogs}

      <ConfirmDialog
        visible={confirmCreate}
        title="New agent mode"
        body="Create a custom agent mode? It starts as a copy of the current mode's per-tool permissions; you can edit every switch before saving."
        confirmLabel="Create"
        onConfirm={openCreate}
        onCancel={() => setConfirmCreate(false)}
      />
      <ConfirmDialog
        visible={!!deleting}
        title={`Delete "${deleting?.name ?? ""}"?`}
        body="This custom mode will be removed. Conversations bound to it fall back to the Read mode."
        confirmLabel="Delete"
        danger
        onConfirm={() => void doDelete()}
        onCancel={() => setDeleting(null)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  list: { paddingBottom: 24 },
  rowWrap: { flexDirection: "row", alignItems: "center" },
  row: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    minHeight: 56,
  },
  rowPressed: { opacity: 0.7 },
  roundel: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  roundelText: { fontFamily: "monospace", fontWeight: "600", includeFontPadding: false, textAlign: "center" },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { fontWeight: "600" },
  rowSub: {},
  rowActions: { flexDirection: "row", alignItems: "center", marginRight: 4 },
  headerActions: { flexDirection: "row", alignItems: "center" },
})
