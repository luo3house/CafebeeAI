/**
 * Agent Mode picker + management (the "tool mode" switcher): ONE page serves both entry points.
 * - From the chat input-bar roundel (`bindTo` = { projectId, convId }): the conversation's mode is highlighted
 *   and tapping a row rebinds THIS conversation (sticky write like the model binding; affects only the next
 *   tool calls, never interrupts a running turn) + remembers it as the app's last-used mode.
 * - From Settings ("Agent Mode" row, no bindTo): the last-used (new-conversation default) mode is highlighted
 *   and tapping a row rewrites that default. Both entries highlight and switch through the same list.
 * List form follows the management-page standard (rule 27): FlatList(padding 12) + Card(marginVertical 8) +
 * Card.Title(minHeight 56, one title line + one subtitle line) + List.Icon on the left + the row actions in
 * `cardActions` on the right. Selected row = full card `secondaryContainer` + `onSecondaryContainer` text /
 * icon (rule 18); selection text never uses `primary`.
 * Rows: built-ins pinned first (Untrusted/Read/Edit/All - immutable), then custom modes localeCompare.
 * Row menu (dots-horizontal): Edit permissions / Rename / Duplicate (custom rows) and Duplicate only
 * (built-ins, which cannot be modified). Rename + Duplicate + create all go through the same AppDialog name
 * prompt (local state + useModalInputFocus + validateAgentModeName; an invalid or duplicate name keeps the
 * dialog open with a problem notice). Header [+] -> name dialog -> the Edit page, which starts from the
 * CURRENT mode's switches as the template (that is also the "copy a built-in" path).
 * Header also carries the rule-38 transfer icons (export-variant / file-import) for `v1/agentmode`.
 */
import React, { useCallback, useState } from "react"
import { FlatList, RefreshControl, StyleSheet, Text, View } from "react-native"
import { Card, IconButton, List, Menu, TextInput, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useFocusEffect } from "@react-navigation/native"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import {
  AGENT_MODE_NAME_MAX,
  kAgentModeStore,
  saveLastUsedAgentModeId,
  toolClass,
  validateAgentModeName,
  type AgentMode,
  type AgentModeTools,
} from "../../../core/agent-modes"
import { updateConversationMeta } from "../../../state/chat"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { useYamlTransfer } from "../../components/yaml-transfer"
import { KIND_AGENT_MODE } from "../../../core/transfer"
import { AppPressable } from "../../components/app-pressable"
import { AppDialog } from "../../components/app-dialog"
import { ConfirmDialog } from "../../components/confirm-dialog"
import { dialogCompact } from "../../components/dialog-compact"
import { DialogButton } from "../../components/dialog-button"
import { dialogLiftStyle, useKeyboardLift } from "../../use-keyboard-lift"
import { useModalInputFocus } from "../../use-modal-input-focus"

export interface AgentModePickerParams {
  /** Present = chat entry: tapping a row rebinds this conversation. Absent = Settings entry: rewrites the default. */
  bindTo?: { projectId: string; convId: string }
  /** Effective mode id currently in force (highlight source) */
  currentId: string
}

/** The one name prompt behind create / rename / duplicate. `target` is the row the action came from. */
type NamingState = { kind: "create" } | { kind: "rename" | "duplicate"; target: AgentMode } | null

const DUPLICATE_SUFFIX = " copy"

/** `${name} copy`, keeping the whole name inside AGENT_MODE_NAME_MAX (the base is trimmed to make room). */
function duplicatePrefill(name: string): string {
  const base = name.trim().slice(0, AGENT_MODE_NAME_MAX - DUPLICATE_SUFFIX.length).trim()
  return `${base}${DUPLICATE_SUFFIX}`
}

/** "RWE" style letter summary of the auto-approved tool classes (subtitle decoration). */
function classSummary(tools: AgentModeTools): string {
  return Object.entries(tools)
    .filter(([, on]) => on)
    .map(([name]) => toolClass(name)?.[0]?.toUpperCase() ?? "?")
    .join("")
}

export function AgentModePickerScreen({ navigation, route }: { navigation: any; route: { params?: AgentModePickerParams } }) {
  const theme = useTheme<MD3Theme>()
  const insets = useSafeAreaInsets()
  const bindTo = route.params?.bindTo
  const [modes, setModes] = useState<AgentMode[]>([])
  const [currentId, setCurrentId] = useState(route.params?.currentId ?? "")
  const [deleting, setDeleting] = useState<AgentMode | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [naming, setNaming] = useState<NamingState>(null)
  const [nameText, setNameText] = useState("")
  const [refreshing, setRefreshing] = useState(false)
  const keyboardLift = useKeyboardLift()
  const dlgStyle = dialogLiftStyle(keyboardLift)
  const nameInputRef = useModalInputFocus(naming !== null)

  const refresh = useCallback(() => {
    setModes(kAgentModeStore().list())
    if (!route.params?.currentId) setCurrentId(kAgentModeStore().effectiveId(null))
    // route.params.currentId is fixed per mount (the binding at open time); re-reads only refill the list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useFocusEffect(refresh)

  const onRefresh = useCallback(() => {
    setRefreshing(true)
    try {
      refresh()
    } finally {
      setRefreshing(false)
    }
  }, [refresh])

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
          <IconButton icon="export-variant" size={20} disabled={transfer.exporting} onPress={transfer.openExport} />
          <IconButton icon="file-import" size={20} disabled={transfer.importing} onPress={transfer.openImport} />
          <IconButton
            icon="plus"
            size={22}
            onPress={() => {
              setNameText("")
              setNaming({ kind: "create" })
            }}
          />
        </View>
      ),
    })
  }, [navigation, transfer.exporting, transfer.importing, transfer.openExport, transfer.openImport])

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

  const openRename = (target: AgentMode) => {
    setMenuFor(null)
    setNameText(target.name)
    setNaming({ kind: "rename", target })
  }

  const openDuplicate = (target: AgentMode) => {
    setMenuFor(null)
    setNameText(duplicatePrefill(target.name))
    setNaming({ kind: "duplicate", target })
  }

  /**
   * The single writer behind all three name flows. Create hands the name to the Edit page (which writes on
   * save); rename / duplicate write here and stay on the list. An invalid name keeps the dialog open.
   */
  const commitName = async () => {
    const state = naming
    if (!state) return
    if (state.kind === "create") {
      const err = validateAgentModeName(nameText, (lower) => kAgentModeStore().nameTaken(lower))
      if (err) {
        showNotice(err, { title: "Invalid name" })
        return
      }
      const name = nameText.trim()
      setNaming(null)
      const template = kAgentModeStore().get(currentId) ?? kAgentModeStore().get(kAgentModeStore().effectiveId(null))
      navigation.navigate("AgentModeEdit", { name, templateTools: template?.tools })
      return
    }
    const target = state.target
    // Rename may keep its own name (exclude the row); a duplicate must be unique against EVERY mode,
    // the row it copies from included.
    const err = validateAgentModeName(nameText, (lower) =>
      state.kind === "duplicate" ? kAgentModeStore().nameTaken(lower) : kAgentModeStore().nameTaken(lower, target.id)
    )
    if (err) {
      showNotice(err, { title: "Invalid name" })
      return
    }
    const name = nameText.trim()
    setNaming(null)
    try {
      if (state.kind === "rename") {
        if (name === target.name) return // nothing changed
        await kAgentModeStore().rename(target.id, name)
      } else {
        await kAgentModeStore().create(name, { ...target.tools })
        showToast("Mode duplicated")
      }
      refresh()
    } catch (err2: any) {
      showNotice(String(err2?.message ?? err2), { title: state.kind === "rename" ? "Rename failed" : "Duplicate failed" })
    }
  }

  const namingCopy =
    naming?.kind === "rename"
      ? { title: "Rename mode", confirm: "Save" }
      : naming?.kind === "duplicate"
      ? { title: "Duplicate mode", confirm: "Create" }
      : { title: "New agent mode", confirm: "Next" }

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <FlatList
        data={modes}
        keyExtractor={(m) => m.id}
        contentContainerStyle={styles.listPad}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        ListEmptyComponent={
          <Text style={[styles.empty, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 14) }]}>No agent modes yet</Text>
        }
        renderItem={({ item }) => {
          const selected = item.id === currentId
          const cls = classSummary(item.tools)
          const selectedText = { color: theme.colors.onSecondaryContainer }
          return (
            <AppPressable accessibilityRole="button" onPress={() => void switchTo(item)}>
              <Card style={[styles.card, selected && { backgroundColor: theme.colors.secondaryContainer }]}>
                <Card.Title
                  style={styles.cardTitle}
                  title={item.name}
                  titleNumberOfLines={1}
                  titleStyle={selected ? selectedText : undefined}
                  subtitle={`${item.builtin ? "Built-in" : "Custom"} · auto-approves ${cls || "none"}`}
                  subtitleNumberOfLines={1}
                  subtitleStyle={selected ? selectedText : undefined}
                  left={(p) => (
                    <List.Icon {...p} icon="shield-check-outline" color={selected ? theme.colors.onSecondaryContainer : undefined} />
                  )}
                  right={() => (
                    <View style={styles.cardActions}>
                      <Menu
                        visible={menuFor === item.id}
                        onDismiss={() => setMenuFor(null)}
                        anchor={<IconButton icon="dots-horizontal" size={20} onPress={() => setMenuFor(item.id)} />}
                      >
                        {!item.builtin ? (
                          <Menu.Item
                            title="Edit permissions"
                            leadingIcon="tune-variant"
                            onPress={() => {
                              setMenuFor(null)
                              navigation.navigate("AgentModeEdit", { modeId: item.id })
                            }}
                          />
                        ) : null}
                        {!item.builtin ? (
                          <Menu.Item title="Rename" leadingIcon="rename-box" onPress={() => openRename(item)} />
                        ) : null}
                        <Menu.Item title="Duplicate" leadingIcon="content-copy" onPress={() => openDuplicate(item)} />
                        {!item.builtin ? (
                          <Menu.Item
                            title="Delete"
                            leadingIcon="delete-outline"
                            titleStyle={{ color: theme.colors.error }}
                            onPress={() => {
                              setMenuFor(null)
                              setDeleting(item)
                            }}
                          />
                        ) : null}
                      </Menu>
                    </View>
                  )}
                />
              </Card>
            </AppPressable>
          )
        }}
      />
      {transfer.dialogs}

      <AppDialog visible={naming !== null} onDismiss={() => setNaming(null)} style={dlgStyle}>
        <AppDialog.Title style={dialogCompact.title}>{namingCopy.title}</AppDialog.Title>
        <AppDialog.Content style={dialogCompact.content}>
          <TextInput
            ref={nameInputRef}
            mode="outlined"
            dense
            label={`Name (max ${AGENT_MODE_NAME_MAX})`}
            value={nameText}
            onChangeText={setNameText}
            autoCapitalize="none"
            autoCorrect={false}
          />
        </AppDialog.Content>
        <AppDialog.Actions style={dialogCompact.actions}>
          <DialogButton onPress={() => setNaming(null)}>Cancel</DialogButton>
          <DialogButton mode="contained" onPress={() => void commitName()}>
            {namingCopy.confirm}
          </DialogButton>
        </AppDialog.Actions>
      </AppDialog>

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
  listPad: { padding: 12 },
  card: { marginVertical: 8 },
  cardTitle: { minHeight: 56 },
  cardActions: { flexDirection: "row", alignItems: "center", marginRight: 4 },
  empty: { textAlign: "center", marginTop: 24 },
  headerActions: { flexDirection: "row", alignItems: "center" },
})