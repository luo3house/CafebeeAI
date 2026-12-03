/**
 * Runner Management (Settings > Remote Runner > Runner Management).
 *
 * CRUD list for the runner registry (`core/runners.ts`): one Card per endpoint, header `+` to add, row tap to edit.
 * Follows rule 27's management-list conventions (Card + Card.Title, list padding 12, empty state centered
 * `onSurfaceVariant`).
 *
 * Deliberately minimal after the runner_id change: order has no functional meaning any more (the model addresses an
 * endpoint by id, not by position), so the per-row `dots-horizontal` menu with Move up / Move down is gone and the
 * whole row is one AppPressable into the form screen - which is also where Delete lives now. That keeps the entire
 * CRUD lifecycle on one screen and leaves this one as a pure index.
 *
 * Secrets: only a boolean "token set" ever reaches the UI - the token itself lives in EncryptedStorage and is written
 * by the form (rule 29).
 */
import React, { useCallback, useLayoutEffect, useState } from "react"
import { FlatList, RefreshControl, StyleSheet, View } from "react-native"
import { Card, IconButton, List, Text, useTheme } from "react-native-paper"
import { useFocusEffect } from "@react-navigation/native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs } from "../../../app/app.ui.theme"
import { AppPressable } from "../../components/app-pressable"
import { useYamlTransfer } from "../../components/yaml-transfer"
import { KIND_RUNNER } from "../../../core/transfer"
import { kRunnerRegistry, isSecureUrl, type RunnerRecord } from "../../../core/runners"

export function RunnersScreen({ navigation }: { navigation: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const [items, setItems] = useState<RunnerRecord[]>([])
  const [refreshing, setRefreshing] = useState(false)

  const refresh = useCallback(() => setItems([...kRunnerRegistry().list()]), [])
  useFocusEffect(refresh)

  const transfer = useYamlTransfer({
    navigation,
    accepted: [KIND_RUNNER],
    filePrefix: "runners",
    noun: "runners",
    withSecrets: true,
    onApplied: refresh,
    exportDescription:
      "Writes one v1/runner document per endpoint (name, base URL, tags). Access tokens are written as -- DEDUCTED -- unless you include secrets.",
    importDescription:
      "Import v1/runner documents: pick an existing .yaml file, or enter the text to review it before applying. An entry whose id already exists is updated; entries without a matching id are added.",
  })

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <IconButton icon="shield-check-outline" size={20} onPress={() => navigation.navigate("RunnerCa")} />
          <IconButton icon="export-variant" size={20} disabled={transfer.exporting} onPress={transfer.openExport} />
          <IconButton icon="file-import" size={20} disabled={transfer.importing} onPress={transfer.openImport} />
          <IconButton icon="plus" size={22} onPress={() => navigation.navigate("RunnerForm", {})} />
        </View>
      ),
    })
  }, [navigation, transfer.exporting, transfer.importing, transfer.openExport, transfer.openImport])

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <FlatList
        data={items}
        keyExtractor={(r) => r.id}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true)
              refresh()
              setRefreshing(false)
            }}
          />
        }
        ListEmptyComponent={
          <Text style={[styles.empty, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 14) }]}>
            No runners configured yet. Add the address of a machine you own; until one exists the AI is not offered the
            runner tools at all.
          </Text>
        }
        renderItem={({ item }) => (
          <AppPressable onPress={() => navigation.navigate("RunnerForm", { runnerId: item.id })}>
            <Card style={styles.card}>
              <Card.Title
                title={item.name}
                titleNumberOfLines={1}
                subtitle={[item.baseUrl, item.tags.map((t) => `#${t}`).join(" ")].filter(Boolean).join(" · ")}
                subtitleNumberOfLines={1}
                left={(props) => (
                  <List.Icon
                    {...props}
                    icon={isSecureUrl(item.baseUrl) ? "server-network" : "server-network-off"}
                    // An http endpoint is a deliberate downgrade, not an error: it is flagged, not painted red.
                    color={isSecureUrl(item.baseUrl) ? undefined : theme.colors.tertiary}
                  />
                )}
                right={() => <IconButton icon="chevron-right" size={20} style={styles.chevron} />}
              />
            </Card>
          </AppPressable>
        )}
      />

      {transfer.dialogs}
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listContent: { padding: 12 },
  empty: { textAlign: "center", marginTop: 24 },
  card: { marginVertical: 4 },
  chevron: { marginRight: 4 },
})