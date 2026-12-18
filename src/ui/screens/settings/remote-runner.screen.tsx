/**
 * Second-level Remote Runner screen (Settings > Remote Runner): the Runner Management / Runner CA entries.
 * The former runner enable switch was removed 2026-11-28 (runnerEnabled is gone - the four runner tools are
 * always offered; permission control moved to the Agent Mode's Runner-class switches). No inner subheader:
 * the section name equals the page title.
 */
import React from "react"
import { ScrollView, StyleSheet } from "react-native"
import { List, Divider } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"

export function SettingsRunnerScreen({ navigation }: { navigation: any }) {
  const insets = useSafeAreaInsets()

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom }}>
      <List.Section>
        <List.Item
          style={styles.listItem}
          title="Runner Management"
          description="Endpoints, tags and access tokens; the AI picks one by id"
          left={(p) => <List.Icon {...p} icon="server" />}
          onPress={() => navigation.navigate("Runners")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Runner CA"
          description="Sign leaf certificates for https runners; the CA key never leaves this device"
          left={(p) => <List.Icon {...p} icon="shield-key-outline" />}
          onPress={() => navigation.navigate("RunnerCa")}
        />
      </List.Section>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listItem: { minHeight: 44, paddingVertical: 2 },
})
