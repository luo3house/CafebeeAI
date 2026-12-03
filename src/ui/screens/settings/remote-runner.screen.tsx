/**
 * Second-level Remote Runner screen (Settings > Remote Runner): the experimental runner enable switch
 * and its dangerous confirmation, plus the Runner Management / Runner CA entries — moved verbatim out
 * of the Settings home page (rule 40, zero behavior change). No inner subheader: the section name
 * equals the page title.
 */
import React, { useState } from "react"
import { ScrollView, StyleSheet, View } from "react-native"
import { List, Divider, Switch } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { settings, setRunnerEnabled } from "../../../state/settings"
import { ConfirmDialog } from "../../components/confirm-dialog"

export function SettingsRunnerScreen({ navigation }: { navigation: any }) {
  const snap = useSnapshot(settings)
  const insets = useSafeAreaInsets()
  const [confirmRunner, setConfirmRunner] = useState(false)

  const toggleRunner = (next: boolean) => {
    if (next) setConfirmRunner(true)
    else setRunnerEnabled(false)
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom }}>
      <List.Section>
        <List.Item
          style={styles.listItem}
          title="Remote runner (experimental)"
          description="Let the AI upload code to a machine you own, run commands there, and bring results back"
          left={(p) => <List.Icon {...p} icon="server-network" />}
          onPress={() => toggleRunner(!snap.runnerEnabled)}
          right={() => (
            <View style={styles.switchWrap}>
              <Switch value={snap.runnerEnabled} onValueChange={toggleRunner} />
            </View>
          )}
        />
        <Divider />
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
        <ConfirmDialog
          visible={confirmRunner}
          title="Enable the remote runner?"
          body="Project files you choose will leave this device and be sent to a runner endpoint you configure, where shell commands run with no isolation or resource limits - a command can exhaust that machine. A runner machine is a temporary workbench on hardware you own, not a sandbox. Bring results back into the project only after approving the file list."
          confirmLabel="Enable"
          danger
          onConfirm={() => {
            setRunnerEnabled(true)
            setConfirmRunner(false)
          }}
          onCancel={() => setConfirmRunner(false)}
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
