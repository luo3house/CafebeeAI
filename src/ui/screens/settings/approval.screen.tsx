/**
 * Second-level Approval screen (Settings > Approval): the auto-approve writes switch and its one-time
 * enable confirmation — moved verbatim out of the Settings home page (rule 4, zero behavior change).
 * The inner "Tool approval" subheader is kept deliberately: it does not repeat the page title.
 */
import React, { useState } from "react"
import { ScrollView, StyleSheet, View } from "react-native"
import { List, Switch } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { settings, setAutoApproveWrites } from "../../../state/settings"
import { ConfirmDialog } from "../../components/confirm-dialog"

export function SettingsApprovalScreen() {
  const snap = useSnapshot(settings)
  const insets = useSafeAreaInsets()
  const [confirmAuto, setConfirmAuto] = useState(false)

  const toggleAutoApprove = (next: boolean) => {
    if (next) setConfirmAuto(true)
    else setAutoApproveWrites(false)
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom }}>
      <List.Section>
        <List.Subheader>Tool approval</List.Subheader>
        <List.Item
          style={styles.listItem}
          title="Auto-approve writes"
          description="When on, AI file writes/edits/downloads run without per-step confirmation"
          left={(p) => <List.Icon {...p} icon="shield-check-outline" />}
          onPress={() => toggleAutoApprove(!snap.autoApproveWrites)}
          right={() => (
            <View style={styles.switchWrap}>
              <Switch value={snap.autoApproveWrites} onValueChange={toggleAutoApprove} />
            </View>
          )}
        />
        <ConfirmDialog
          visible={confirmAuto}
          title="Enable auto-approve?"
          body="AI file writes, edits, and URL downloads will run automatically without asking each time. Judge risky operations yourself; the choice is kept across restarts."
          confirmLabel="Enable"
          danger
          onConfirm={() => {
            setAutoApproveWrites(true)
            setConfirmAuto(false)
          }}
          onCancel={() => setConfirmAuto(false)}
        />
      </List.Section>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listItem: { minHeight: 44, paddingVertical: 2 },
  switchWrap: { justifyContent: "center", marginRight: 4 },
})
