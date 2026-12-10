/**
 * Second-level "Background & Notifications" screen (Settings > Background & Notifications): the
 * completion-notifications opt-in switch (explain -> Android runtime permission -> enable; denial
 * bounces the switch back off) and the battery-optimization entry — moved verbatim out of the Settings
 * home page (rule 39, zero behavior change). No inner subheader: the section name equals the page title.
 */
import React, { useState } from "react"
import { Platform, PermissionsAndroid, ScrollView, StyleSheet, View } from "react-native"
import { List, Divider, Switch } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { settings, setCompletionNotifications } from "../../../state/settings"
import { ConfirmDialog } from "../../components/confirm-dialog"
import { showNotice } from "../../../state/notice"
import { cancelAllNotifications, notificationsAllowed } from "../../../state/notifications"

export function SettingsBackgroundScreen({ navigation }: { navigation: any }) {
  const snap = useSnapshot(settings)
  const insets = useSafeAreaInsets()
  const [confirmNotifications, setConfirmNotifications] = useState(false)

  /** Opt-in flow (rule: switch default off): explain → Android runtime permission → enable. Denial bounces the switch back off. */
  const enableNotifications = async () => {
    setConfirmNotifications(false)
    try {
      if (Platform.OS === "android" && Number(Platform.Version) >= 33) {
        const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
        if (result !== PermissionsAndroid.RESULTS.GRANTED) {
          showNotice(
            "Notification permission was denied. You can retry the switch, or allow notifications in system settings.",
            { title: "Permission denied" }
          )
          return
        }
      }
      if (!(await notificationsAllowed())) {
        showNotice(
          "Notification permission was denied. You can retry the switch, or allow notifications in system settings.",
          { title: "Permission denied" }
        )
        return
      }
      setCompletionNotifications(true)
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Notifications unavailable" })
    }
  }

  const toggleNotifications = (next: boolean) => {
    if (next) {
      setConfirmNotifications(true)
      return
    }
    setCompletionNotifications(false)
    cancelAllNotifications()
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom }}>
      <List.Section>
        <List.Item
          style={styles.listItem}
          title="Completion notifications"
          description="Notify when replies finish in the background or in another conversation"
          left={(p) => <List.Icon {...p} icon="bell-outline" />}
          onPress={() => toggleNotifications(!snap.completionNotifications)}
          right={() => (
            <View style={styles.switchWrap}>
              <Switch value={snap.completionNotifications} onValueChange={toggleNotifications} />
            </View>
          )}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Battery optimization"
          description="Keep background replies alive"
          left={(p) => <List.Icon {...p} icon="battery-heart-variant" />}
          onPress={() => navigation.navigate("BatteryOptimization")}
        />
        <ConfirmDialog
          visible={confirmNotifications}
          title="Enable notifications?"
          body="You'll get a notification when a reply finishes or needs your attention while CafebeeAI is in the background. Android will ask for permission next."
          confirmLabel="Continue"
          onConfirm={() => void enableNotifications()}
          onCancel={() => setConfirmNotifications(false)}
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
