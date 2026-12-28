/**
 * Runner Summary page (rule 42): the GLOBAL view of every in-memory live runner environment - all sessions and
 * projects (the operational surface; the chat page's chip strip shows only the current conversation's). Row layout
 * follows the Skill Hub page (rule 27 Card + Card.Title, the action is a compact button OUTSIDE the row pressable -
 * AppPressable must not nest a Paper Button): title = runner name, subtitle = env id + base URL + tags (the "runner
 * type"; the OWNING CONVERSATION is deliberately not shown - an `ls` in the CLI tells the user what is running).
 * The row belonging to the conversation that opened this page is highlighted (`secondaryContainer`, rule 18
 * selected-row semantics).
 * Row tap = the Runner CLI for THAT environment's conversation (user execs are conversation-scoped in
 * `runUserExec`). The row's [Close] = FORCE close (always available, even mid-turn): one ConfirmDialog, then
 * `closeEnvironment` drops the environment from memory and fires one un-awaited /v1/release at the runner (errors
 * swallowed - its idle TTL reclaims the environment anyway). The header gear = explanatory ConfirmDialog ->
 * Settings' Runner Management page (rule 34 gear pattern: never jump pages on a bare icon without copy).
 * Rule 25/27: pull-to-refresh + recompute on focus (the runner registry is not a valtio store).
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { FlatList, RefreshControl, StyleSheet, View } from "react-native"
import { useFocusEffect, useNavigation } from "@react-navigation/native"
import { Card, IconButton, List, Text, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { subscribe } from "valtio"
import { fs } from "../../../app/app.ui.theme"
import { closeEnvironment, listLiveEnvs, noteRunnerHook, runnerflow, type LiveEnvItem } from "../../../state/runnerflow"
import { kRunnerRegistry } from "../../../core/runners"
import { AppPressable } from "../../components/app-pressable"
import { ConfirmDialog } from "../../components/confirm-dialog"
import { DialogButton } from "../../components/dialog-button"

export function RunnerSummaryScreen({ route }: { route: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const navigation = useNavigation<any>()
  const params: { projectId?: string; convId?: string } | undefined = route?.params
  const projectId = params?.projectId ?? ""
  const convId = params?.convId ?? ""
  const [items, setItems] = useState<LiveEnvItem[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [pendingClose, setPendingClose] = useState<LiveEnvItem | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)

  // Header gear (rule 34 pattern): an explanatory dialog BEFORE leaving for the global Settings page.
  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => <IconButton icon="cog-outline" size={22} onPress={() => setSettingsOpen(true)} />,
    })
  }, [navigation])

  const compute = useCallback(() => {
    const next = listLiveEnvs().sort((a, b) => {
      const aCur = a.projectId === projectId && a.convId === convId
      const bCur = b.projectId === projectId && b.convId === convId
      if (aCur !== bCur) return aCur ? -1 : 1
      return b.createdAt - a.createdAt
    })
    setItems(next)
  }, [projectId, convId])
  const computeRef = useRef(compute)
  computeRef.current = compute

  useEffect(() => {
    computeRef.current()
    return subscribe(runnerflow, () => computeRef.current())
  }, [projectId, convId])

  useFocusEffect(
    useCallback(() => {
      noteRunnerHook()
      computeRef.current()
    }, [])
  )

  const refresh = async () => {
    setRefreshing(true)
    try {
      compute()
    } finally {
      setRefreshing(false)
    }
  }

  const renderItem = ({ item }: { item: LiveEnvItem }) => {
    const record = kRunnerRegistry().get(item.runnerId)
    const tags = (record?.tags ?? []).join(" ")
    const current = item.projectId === projectId && item.convId === convId
    const subtitle = `env ${item.envId.slice(0, 6)} · ${record?.baseUrl ?? item.runnerId}${tags ? ` · ${tags}` : ""}`
    return (
      <Card style={[styles.card, current ? { backgroundColor: theme.colors.secondaryContainer } : null]}>
        <View style={styles.row}>
          <AppPressable style={styles.rowMain} onPress={() => navigation.navigate("RunnerCli", { projectId: item.projectId, convId: item.convId })}>
            <Card.Title
              style={styles.cardTitle}
              title={record?.name ?? item.runnerId}
              titleNumberOfLines={1}
              titleStyle={current ? { color: theme.colors.onSecondaryContainer } : undefined}
              subtitle={subtitle}
              subtitleNumberOfLines={1}
              subtitleStyle={current ? { color: theme.colors.onSecondaryContainer } : undefined}
              left={(props) => (
                <List.Icon
                  {...props}
                  icon="server-network"
                  color={current ? theme.colors.onSecondaryContainer : theme.colors.onSurfaceVariant}
                />
              )}
            />
          </AppPressable>
          <View style={styles.rowAction}>
            <DialogButton mode="outlined" onPress={() => setPendingClose(item)}>
              Close
            </DialogButton>
          </View>
        </View>
      </Card>
    )
  }

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <FlatList
        data={items}
        keyExtractor={(item) => `${item.projectId}:${item.convId}`}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void refresh()
            }}
          />
        }
        renderItem={renderItem}
        ListEmptyComponent={
          <Text style={[styles.empty, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 13) }]}>
            No active runner environment right now. The model creates one the first time it runs something on a
            runner.
          </Text>
        }
      />
      <ConfirmDialog
        visible={!!pendingClose}
        title="Close environment"
        body={
          "Force-closes this environment: it is removed from the app and the runner is asked to release it. " +
          "If the runner cannot be reached, its idle timeout reclaims the environment anyway. Anything installed " +
          "inside is lost - the model creates a fresh environment the next time it runs something on a runner."
        }
        confirmLabel="Close"
        danger
        onConfirm={() => {
          const target = pendingClose
          setPendingClose(null)
          if (target) closeEnvironment(target.projectId, target.convId)
        }}
        onCancel={() => setPendingClose(null)}
      />
      <ConfirmDialog
        visible={settingsOpen}
        title="Runner Management"
        body="Opens Settings, where runner endpoints are configured (add, edit or remove runners and their certificates)."
        confirmLabel="Open"
        onConfirm={() => {
          setSettingsOpen(false)
          navigation.navigate("Runners")
        }}
        onCancel={() => setSettingsOpen(false)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listContent: { padding: 12 },
  card: { marginVertical: 8 },
  row: { flexDirection: "row", alignItems: "center" },
  rowMain: { flex: 1 },
  cardTitle: { minHeight: 56 },
  rowAction: { marginRight: 8 },
  empty: { marginTop: 24, textAlign: "center", paddingHorizontal: 24, lineHeight: 20 },
})
