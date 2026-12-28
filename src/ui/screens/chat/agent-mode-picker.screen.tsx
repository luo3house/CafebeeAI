/**
 * Agent Mode picker + management (the "tool mode" switcher): ONE page serves both entry points.
 * - From the chat input-bar roundel (`bindTo` = { projectId, convId }): the conversation's bound mode is
 *   highlighted, tapping a row rebinds THIS conversation (sticky write like the model binding; affects only
 *   the next tool calls, never interrupts a running turn), remembers it as the app's last-used mode, shows
 *   "Current mode: <name>" and returns to the chat.
 * - From Settings ("Agent Mode" row, no bindTo): purely a MANAGEMENT page - rows are NOT pressable (no press
 *   feedback, tapping one can never navigate away), only the row menu acts, and NO row is highlighted: the
 *   app's last-used mode is a cache for NEW conversations, not a setting marked here.
 * List form follows the management-page standard (rule 27): FlatList(padding 12) + Card(marginVertical 8) +
 * Card.Title(minHeight 56, one title line + one subtitle line) + List.Icon on the left + the row actions in
 * `cardActions` on the right. Selected row = full card `secondaryContainer` + `onSecondaryContainer` text /
 * icon (rule 18); selection text never uses `primary`.
 * Subtitle = permission counts (`approve 5 · ask 8`, zero counts omitted) because permission is tri-state
 * (deny / ask / approve, core/agent-modes.ts) and a letter summary lost its meaning.
 * Rows: built-ins pinned first (Untrusted/Read/Edit/All/Disabled - immutable), then custom modes localeCompare.
 * Row menu (dots-horizontal): View permissions (READ-ONLY for built-ins, which are a fixed policy - the page
 * opens with no save icon and inert segments) / Edit permissions / Rename / Duplicate / Delete (custom rows;
 * built-ins keep View permissions + Duplicate only). Rename + Duplicate + create all go through the same
 * AppDialog name prompt (local state + useModalInputFocus + validateAgentModeName; an invalid or duplicate
 * name keeps the dialog open with a problem notice). Header [+] -> name dialog -> the Edit page, which starts
 * from a blank all-`ask` map; Duplicate is the path to a changeable copy of an existing (or built-in) mode.
 * Header also carries the rule-38 transfer icons (export-variant / file-import) for `v1/agentmode`.
 */
import React, { useCallback, useState } from "react"
import { FlatList, RefreshControl, StyleSheet, Text, View } from "react-native"
import { Card, IconButton, List, Menu, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useFocusEffect } from "@react-navigation/native"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import {
  AGENT_MODE_NAME_MAX,
  kAgentModeStore,
  saveLastUsedAgentModeId,
  validateAgentModeName,
  type AgentMode,
  type AgentModePermission,
  type AgentModeTools,
} from "../../../core/agent-modes"
import { updateConversationMeta } from "../../../state/chat"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { useYamlTransfer } from "../../components/yaml-transfer"
import { KIND_AGENT_MODE } from "../../../core/transfer"
import { AppPressable } from "../../components/app-pressable"
import { AppDialog } from "../../components/app-dialog"
import { DialogTextInput } from "../../components/dialog-text-input"
import { ConfirmDialog } from "../../components/confirm-dialog"
import { dialogCompact } from "../../components/dialog-compact"
import { DialogButton } from "../../components/dialog-button"
import { dialogLiftStyle, useKeyboardLift } from "../../use-keyboard-lift"
import { useModalInputFocus } from "../../use-modal-input-focus"

export interface AgentModePickerParams {
  /** Present = chat entry: tapping a row rebinds this conversation. Absent = Settings entry: management only. */
  bindTo?: { projectId: string; convId: string }
  /** Chat entry only: the conversation's effective mode id (the highlight source). Absent = no row is highlighted. */
  currentId?: string
}

/** The one name prompt behind create / rename / duplicate. `target` is the row the action came from. */
type NamingState = { kind: "create" } | { kind: "rename" | "duplicate"; target: AgentMode } | null

const DUPLICATE_SUFFIX = " copy"

/** `${name} copy`, keeping the whole name inside AGENT_MODE_NAME_MAX (the base is trimmed to make room). */
function duplicatePrefill(name: string): string {
  const base = name.trim().slice(0, AGENT_MODE_NAME_MAX - DUPLICATE_SUFFIX.length).trim()
  return `${base}${DUPLICATE_SUFFIX}`
}

/** "approve 5 · ask 8 · deny 2" - only non-zero counts, in Deny/Ask/Approve order's reverse for readability. */
function permissionSummary(tools: AgentModeTools): string {
  const counts = { approve: 0, ask: 0, deny: 0 } as Record<AgentModePermission, number>
  for (const value of Object.values(tools)) counts[value] += 1
  const parts = (["approve", "ask", "deny"] as const).filter((k) => counts[k] > 0).map((k) => `${k} ${counts[k]}`)
  return parts.join(" · ") || "ask 13"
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
    // route.params.currentId is fixed per mount (the binding at open time) and only the chat entry sends it;
    // re-reads just refill the list, they never invent a highlight for the management entry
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
    if (!bindTo) return // Settings entry is management-only: rows do not bind anything (see renderItem)
    setCurrentId(mode.id)
    try {
      await saveLastUsedAgentModeId(mode.id)
      await updateConversationMeta(bindTo.projectId, bindTo.convId, { agentModeId: mode.id })
      showToast(`Current mode: ${mode.name}`)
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
      // Create starts from a blank all-ask map (the editor normalizes null -> ask everywhere): an implicit
      // "template from some mode" path would hide which mode seeded it. Copying a mode = the row menu's Duplicate.
      navigation.navigate("AgentModeEdit", { name })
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
          // Highlight ONLY on the chat entry: the Settings entry is a management list and marks no current mode.
          const selected = !!bindTo && item.id === currentId
          const summary = permissionSummary(item.tools)
          const selectedText = { color: theme.colors.onSecondaryContainer }
          const card = (
            <Card style={[styles.card, selected && { backgroundColor: theme.colors.secondaryContainer }]}>
              <Card.Title
                style={styles.cardTitle}
                title={item.name}
                titleNumberOfLines={1}
                titleStyle={selected ? selectedText : undefined}
                subtitle={`${item.builtin ? "Built-in" : "Custom"} · ${summary}`}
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
                      <Menu.Item
                        title={item.builtin ? "View permissions" : "Edit permissions"}
                        leadingIcon={item.builtin ? "eye-outline" : "tune-variant"}
                        onPress={() => {
                          setMenuFor(null)
                          navigation.navigate("AgentModeEdit", { modeId: item.id })
                        }}
                      />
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
          )
          // Chat entry (roundel): the whole card binds the conversation. Settings entry: management only -
          // no pressable at all, so rows carry no press feedback and tapping one can never navigate away.
          return bindTo ? (
            <AppPressable accessibilityRole="button" onPress={() => void switchTo(item)}>
              {card}
            </AppPressable>
          ) : (
            card
          )
        }}
      />
      {transfer.dialogs}

      <AppDialog visible={naming !== null} onDismiss={() => setNaming(null)} style={dlgStyle}>
        <AppDialog.Title style={dialogCompact.title}>{namingCopy.title}</AppDialog.Title>
        <AppDialog.Content style={dialogCompact.content}>
          <DialogTextInput
            ref={nameInputRef}
            mode="outlined"
            dense
            label={`Name (max ${AGENT_MODE_NAME_MAX})`}
            defaultValue={nameText}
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