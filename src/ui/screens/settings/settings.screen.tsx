/**
 * Settings home — a pure index page (second-level structure): seven direct entries first, then four
 * grouped entries that push their preference controls onto second-level screens (Appearance / Approval /
 * Background & notifications / Remote runner). The Data & backup section and its full-app YAML transfer
 * dialogs (rule 38) stay mounted here. No preference controls are inlined on this page.
 */
import React from "react"
import { ScrollView, StyleSheet } from "react-native"
import { List, Divider } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useYamlTransfer } from "../../components/yaml-transfer"
import { ALL_KINDS } from "../../../core/transfer"
import Config from "react-native-config"

export function SettingsScreen({ navigation }: { navigation: any }) {
  const insets = useSafeAreaInsets()

  // Full-app transfer (rule 38): the one surface that imports/exports EVERY kind in one stream.
  const backup = useYamlTransfer({
    navigation,
    accepted: ALL_KINDS,
    filePrefix: "backup",
    noun: "app data",
    withSecrets: true,
    exportDescription:
      "Writes one backup stream: v1/provider documents, v1/git_credential documents, v1/system_prompt documents, v1/skill documents, the single v1/app_settings document (theme, reasoning mode, font size, auto-approve, completion notifications), and the single v1/tls_ca document for the runner CA when one exists. Secret values are written as \"-- DEDUCTED --\" placeholders unless you include them.",
    importDescription:
      "Apply a full or partial v1/* backup: every document whose kind this app knows is routed to its registry (the kind pages can also import single-kind streams on their own). Ids are preserved whenever they are free.",
  })

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom }}>
      {/* Direct entries — order, copy, icons and the APP_DEBUG gate are unchanged. */}
      <List.Section>
        <List.Item
          style={styles.listItem}
          title="Providers"
          description="Configure OpenAI-compatible endpoints, keys, and custom headers"
          left={(p) => <List.Icon {...p} icon="server-network" />}
          onPress={() => navigation.navigate("Providers")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Projects"
          description="Create, rename, and delete projects"
          left={(p) => <List.Icon {...p} icon="folder-cog-outline" />}
          onPress={() => navigation.navigate("ProjectManage")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="System Prompts"
          description="Reusable default-first prompt presets for the chat quick switcher"
          left={(p) => <List.Icon {...p} icon="note-text-outline" />}
          onPress={() => navigation.navigate("SystemPrompts")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Skills"
          description="Text snippets expanded by /name in the chat input"
          left={(p) => <List.Icon {...p} icon="lightning-bolt-outline" />}
          onPress={() => navigation.navigate("Skills")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Global Git Config"
          description="Credentials, commit author, and trusted SSH hosts"
          left={(p) => <List.Icon {...p} icon="git" />}
          onPress={() => navigation.navigate("GitConfig")}
        />
        {/* Gate key is APP_DEBUG - never DEBUG: AGP owns BuildConfig.DEBUG implicitly, and
            dotenv.gradle's String declaration collides with it (generated BuildConfig breaks
            javac in both flavors). See AGENTS.md gotcha. */}
        {Config.APP_DEBUG === "1" && (
          <>
            <Divider />
            <List.Item
              style={styles.listItem}
              title="Debug"
              description="Developer debugging tools"
              left={(p) => <List.Icon {...p} icon="bug-outline" />}
              onPress={() => navigation.navigate("Debug")}
            />
          </>
        )}
        <Divider />
        <List.Item
          style={styles.listItem}
          title="About"
          description={Config.APP_VERSION ? `v${Config.APP_VERSION}` : "-"}
          left={(p) => <List.Icon {...p} icon="information-outline" />}
          onPress={() => navigation.navigate("About")}
        />
      </List.Section>

      {/* Grouped entries — pure purpose copy (no value summary); each pushes its second-level screen. */}
      <List.Section>
        <List.Item
          style={styles.listItem}
          title="Appearance"
          description="Theme, reasoning display mode, and font size"
          left={(p) => <List.Icon {...p} icon="palette-outline" />}
          onPress={() => navigation.navigate("SettingsAppearance")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Approval"
          description="Let AI file writes run without per-step confirmation"
          left={(p) => <List.Icon {...p} icon="shield-check-outline" />}
          onPress={() => navigation.navigate("SettingsApproval")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Background & notifications"
          description="Completion notifications and battery optimization"
          left={(p) => <List.Icon {...p} icon="bell-outline" />}
          onPress={() => navigation.navigate("SettingsBackground")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Remote runner"
          description="Run commands on a machine you own (experimental)"
          left={(p) => <List.Icon {...p} icon="server-network" />}
          onPress={() => navigation.navigate("SettingsRunner")}
        />
      </List.Section>

      <List.Section>
        <List.Subheader>Data & backup</List.Subheader>
        <List.Item
          style={styles.listItem}
          title="Export all data"
          description="One YAML stream: providers, git credentials, prompts, skills, settings, runners"
          left={(p) => <List.Icon {...p} icon="export-variant" />}
          onPress={backup.openExport}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Import data"
          description="Apply a backup file or pasted text; each document routes to its kind"
          left={(p) => <List.Icon {...p} icon="file-import" />}
          onPress={backup.openImport}
        />
      </List.Section>

      {backup.dialogs}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listItem: { minHeight: 44, paddingVertical: 2 },
})
