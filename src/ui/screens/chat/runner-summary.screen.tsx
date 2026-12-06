/**
 * Runner Summary page (rule 42): the gear on the chat page's runner strip opens this vertical list of every
 * (runner, environment) pair the conversation has touched - the same summary the chips show, expanded with the
 * runner's name, base URL and tags. Row layout follows the Skill Hub page (rule 27 Card + Card.Title, the action is
 * a compact button OUTSIDE the row pressable - AppPressable must not nest a Paper Button); the live environment's
 * row is prefixed "In use". Row tap and [Exec] share one semantics: the live environment opens the Runner CLI page,
 * a historical one only explains that it is gone (the model may re-create it on that runner) - never auto-create,
 * never re-bind (re-binding would release the environment the model prepared).
 * Rule 25/27: pull-to-refresh + recompute on focus.
 */
import React, { useCallback, useEffect, useState } from "react"
import { FlatList, RefreshControl, StyleSheet, View } from "react-native"
import { useNavigation } from "@react-navigation/native"
import { Card, List, Text, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs } from "../../../app/app.ui.theme"
import { getEntry } from "../../../state/chat"
import { liveBinding, summarizeRunnerRefs, type RunnerRefSummaryItem } from "../../../state/runnerflow"
import { showNotice } from "../../../state/notice"
import { kRunnerRegistry } from "../../../core/runners"
import type { ChatMessage } from "../../../core/chats"
import { AppPressable } from "../../components/app-pressable"
import { DialogButton } from "../../components/dialog-button"

export function RunnerSummaryScreen({ route }: { route: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const navigation = useNavigation<any>()
  const params: { projectId?: string; convId?: string } | undefined = route?.params
  const projectId = params?.projectId ?? ""
  const convId = params?.convId ?? ""
  const [items, setItems] = useState<RunnerRefSummaryItem[]>([])
  const [refreshing, setRefreshing] = useState(false)

  const compute = useCallback(() => {
    const messages = (getEntry(projectId, convId)?.messages ?? []) as ChatMessage[]
    setItems(summarizeRunnerRefs(messages, liveBinding(projectId, convId)))
  }, [projectId, convId])

  useEffect(() => {
    compute()
  }, [compute])

  const refresh = async () => {
    setRefreshing(true)
    try {
      compute()
    } finally {
      setRefreshing(false)
    }
  }

  /** Chip tap = row tap = [Exec]: live environment -> the CLI page, historical one -> guidance only. */
  const execItem = (item: RunnerRefSummaryItem) => {
    if (item.live) {
      navigation.navigate("RunnerCli", { projectId, convId })
      return
    }
    showNotice(
      "That environment is no longer this conversation's runner environment. Ask the model to use that runner again, then retry.",
      { title: "Runner environment" }
    )
  }

  const renderItem = ({ item }: { item: RunnerRefSummaryItem }) => {
    const record = kRunnerRegistry().get(item.runnerId)
    const tags = (record?.tags ?? []).join(" ")
    const subtitle = `${item.live ? "In use · " : ""}env ${item.envId.slice(0, 6)} · ${record?.baseUrl ?? item.runnerId}${tags ? ` · ${tags}` : ""}`
    return (
      <Card style={styles.card}>
        <View style={styles.row}>
          <AppPressable style={styles.rowMain} onPress={() => execItem(item)}>
            <Card.Title
              style={styles.cardTitle}
              title={record?.name ?? item.runnerId}
              titleNumberOfLines={1}
              subtitle={subtitle}
              subtitleNumberOfLines={1}
              left={(props) => <List.Icon {...props} icon="server-network" />}
            />
          </AppPressable>
          <View style={styles.rowAction}>
            <DialogButton mode="contained" onPress={() => execItem(item)}>
              Exec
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
        keyExtractor={(item) => `${item.runnerId}:${item.envId}`}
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
            No runner environment in this conversation yet. The model creates one the first time it runs something on
            a runner.
          </Text>
        }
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
